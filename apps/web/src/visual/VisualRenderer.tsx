import { ArrowExpand01Icon, Cancel01Icon, SparklesIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type { SurfaceDocument } from "@kiko/protocol/surface"
import { isOpenUICode, parseInlineVisualBlock, repairOpenUI } from "@kiko/protocol/visual"
import { Renderer, type LibraryActionEvent, type OpenUIError } from "@openuidev/react-lang"
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react"
import { MotionConfig } from "motion/react"
import { createPortal } from "react-dom"
import { toast } from "~/components/ui/toast"
import { cn } from "~/lib/utils"
import { enterParts } from "~/chat/transcript/stream-motion"
import { observeVisibleAnimation } from "~/lib/visibleAnimation"
import { VisualPending } from "./VisualPending"
import { kikoOpenUILibrary } from "./registry"
import { createKikoToolProvider } from "./tool-provider"
import { useVisualById } from "./visual-store"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { storedJson } from "../lib/web-storage"

const PERSIST_STORAGE_KEY = "kiko.openui.state.v1"
const MAX_PERSISTED_VISUALS = 60

function hashCodeKey(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `inline:${(h >>> 0).toString(36)}:${input.length}`
}

const PersistedVisuals = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
const NO_PERSISTED_VISUALS: typeof PersistedVisuals.Type = {}
const persistedVisuals = storedJson(PERSIST_STORAGE_KEY, PersistedVisuals, NO_PERSISTED_VISUALS)

function readPersistedState(key: string | null): Record<string, unknown> | undefined {
  return key ? persistedVisuals.read()[key] : undefined
}

function writePersistedState(key: string | null, state: Record<string, unknown>): void {
  if (!key) return
  const map = { ...persistedVisuals.read() }
  delete map[key]
  map[key] = state
  const keys = Object.keys(map)
  for (const oldKey of keys.slice(0, Math.max(0, keys.length - MAX_PERSISTED_VISUALS))) delete map[oldKey]
  persistedVisuals.write(map)
}

export interface VisualActionCallbacks {
  readonly onSend?: (text: string) => void
  readonly onOpenFile?: (target: { readonly id?: string; readonly path?: string; readonly title?: string }) => void
}

interface ErrorBoundaryProps {
  readonly resetKey: string
  readonly children: ReactNode
}

interface ErrorBoundaryState {
  readonly hasError: boolean
  readonly message: string
}

class VisualErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, message: "" }
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : "Failed to render visual.",
    }
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: "" })
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[VisualErrorBoundary]", error, info)
  }

  private readonly handleRetry = (): void => {
    this.setState({ hasError: false, message: "" })
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="viz-shell p-4 text-footnote text-secondary">
          <div className="font-medium text-primary">Couldn&apos;t display visual</div>
          <button
            type="button"
            onClick={this.handleRetry}
            className="mt-2.5 inline-flex h-7 cursor-pointer items-center rounded-[var(--viz-radius-control,8px)] bg-control px-3 text-caption font-medium text-primary hover:bg-control-hover"
          >
            Retry
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

function formatFormStateSummary(
  formState: Record<string, unknown> | undefined,
  formName?: string,
): string {
  if (!formState || typeof formState !== "object") return ""
  const target =
    formName && typeof formState[formName] === "object" && formState[formName] !== null
      ? (formState[formName] as Record<string, unknown>)
      : formState
  const entries: string[] = []
  for (const [key, raw] of Object.entries(target)) {
    if (key.startsWith("$")) continue
    const value = Predicate.hasProperty(raw, "value") ? raw.value : raw
    if (value === undefined || value === null || value === "") continue
    const formatted = Array.isArray(value)
      ? value.join(", ")
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value)
    entries.push(`${key}: ${formatted}`)
  }
  return entries.join("\n")
}

export interface VisualRendererProps extends VisualActionCallbacks {
  /** OpenUI Lang program source. */
  readonly code: string
  /** Optional initial reactive $state / form state map. */
  readonly initialState?: Record<string, unknown>
  readonly specVersion?: string | number
  readonly visualId?: string
  readonly isStreaming?: boolean
  readonly className?: string
}

export function VisualRenderer({
  code,
  initialState,
  specVersion,
  visualId,
  isStreaming = false,
  onSend,
  onOpenFile,
  className,
}: VisualRendererProps) {
  const callbacksRef = useRef({ onSend, onOpenFile })
  const rootRef = useRef<HTMLDivElement>(null)
  // Monotonic arrival: only animate entry when this visual actually streamed in, never on commit or history reload.
  const everStreamedRef = useRef(isStreaming)
  if (isStreaming) everStreamedRef.current = true
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- animates each component a streaming program adds as it mounts
  useEffect(() => (isStreaming && rootRef.current ? enterParts(rootRef.current) : undefined), [isStreaming])
  callbacksRef.current = { onSend, onOpenFile }

  const wasStreamingRef = useRef(isStreaming)
  const [justSettled, setJustSettled] = useState(false)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- fires one-shot settle sheen when streaming transitions from true to false
  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming) {
      setJustSettled(true)
    }
    wasStreamingRef.current = isStreaming
  }, [isStreaming])

  const toolProvider = useMemo(() => createKikoToolProvider(), [])

  const repairedCode = useMemo(
    () => repairOpenUI(code, { streaming: isStreaming }),
    [code, isStreaming],
  )

  const persistKey = useMemo(() => {
    if (visualId) return `live:${visualId}`
    if (isStreaming) return null
    return hashCodeKey(code)
  }, [visualId, isStreaming, code])

  const [liveState, setLiveState] = useState<Record<string, unknown> | undefined>(() => {
    const saved = readPersistedState(persistKey)
    if (initialState && saved) return { ...initialState, ...saved }
    return saved ?? initialState
  })

  const [fatalErrors, setFatalErrors] = useState<readonly OpenUIError[]>([])
  const [renderedEmpty, setRenderedEmpty] = useState(false)
  const [expanded, setExpanded] = useState(false)

  const prevSpecRef = useRef(specVersion)
  const prevInitialStateRef = useRef(initialState)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- restores persisted visual state from storage when the spec version or its data changes
  useEffect(() => {
    const versionChanged = prevSpecRef.current !== specVersion
    const dataChanged = prevInitialStateRef.current !== initialState
    prevSpecRef.current = specVersion
    prevInitialStateRef.current = initialState
    if (!versionChanged && !dataChanged) return
    const saved = readPersistedState(persistKey)
    if (saved && initialState) setLiveState({ ...initialState, ...saved })
    else if (saved) setLiveState(saved)
    else setLiveState(initialState ? { ...initialState } : undefined)
  }, [specVersion, initialState, persistKey])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window Escape listener closes the expanded visual
  useEffect(() => {
    if (!expanded) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [expanded])

  // Check whether the renderer actually produced DOM content once settled.
  // Re-evaluates on DOM mutations so React.lazy chart chunks resolving after the
  // first frame immediately clear the fallback instead of showing both.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- checks rendered DOM only when settled with fatal errors to decide fallback visibility
  useEffect(() => {
    if (isStreaming || fatalErrors.length === 0) {
      setRenderedEmpty(false)
      return
    }
    const evaluateEmpty = () => {
      const el = rootRef.current
      if (!el) {
        setRenderedEmpty(true)
        return
      }
      const isLoadingSkeleton = Boolean(el.querySelector('[aria-busy="true"]'))
      if (isLoadingSkeleton) {
        setRenderedEmpty(false)
        return
      }
      const hasContent =
        el.childElementCount > 0 &&
        (el.textContent?.trim() !== "" || Boolean(el.querySelector("svg,img,input,canvas")))
      setRenderedEmpty(!hasContent)
    }
    const raf = requestAnimationFrame(evaluateEmpty)
    const el = rootRef.current
    const observer =
      el && typeof MutationObserver !== "undefined"
        ? new MutationObserver(evaluateEmpty)
        : null
    observer?.observe(el!, { childList: true, subtree: true, characterData: true })
    return () => {
      cancelAnimationFrame(raf)
      observer?.disconnect()
    }
  }, [isStreaming, fatalErrors, repairedCode])

  const handleStateUpdate = useCallback(
    (nextState: Record<string, unknown>) => {
      setLiveState(nextState)
      writePersistedState(persistKey, nextState)
    },
    [persistKey],
  )

  const handleErrors = useCallback((errors: OpenUIError[]) => {
    const fatal = errors.filter((e) => e.severity !== "warning")
    if (fatal.length > 0 && import.meta.env.DEV) {
      console.warn("[OpenUI diagnostics]", fatal.map((e) => e.message))
    }
    setFatalErrors(fatal)
  }, [])

  const handleAction = useCallback(
    (event: LibraryActionEvent<typeof kikoOpenUILibrary>) => {
      const params = (event.params ?? {}) as Record<string, unknown>
      switch (event.type) {
        case "continue_conversation": {
          const base =
            (typeof params.message === "string" && params.message.trim()) ||
            (typeof event.humanFriendlyMessage === "string" && event.humanFriendlyMessage.trim()) ||
            ""
          const formSummary = formatFormStateSummary(
            event.formState as Record<string, unknown> | undefined,
            event.formName,
          )
          const text =
            base && formSummary
              ? `${base}\n\n${formSummary}`
              : base || formSummary
          if (text) callbacksRef.current.onSend?.(text)
          break
        }
        case "open_url": {
          const url = typeof params.url === "string" ? params.url.trim() : ""
          if (/^https?:\/\//i.test(url)) {
            window.open(url, "_blank", "noopener,noreferrer")
          }
          break
        }
        case "OpenFile": {
          const path = typeof params.path === "string" ? params.path : undefined
          const fileId = typeof params.fileId === "string" ? params.fileId : undefined
          const title = typeof params.title === "string" ? params.title : undefined
          if (path || fileId) {
            callbacksRef.current.onOpenFile?.({ id: fileId, path, title })
          }
          break
        }
        case "Copy": {
          const text = typeof params.text === "string" ? params.text : ""
          if (text && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
            void navigator.clipboard
              .writeText(text)
              .then(() => toast.success("Copied to clipboard"))
              .catch(() => toast.error("Failed to copy"))
          }
          break
        }
        default:
          break
      }
    },
    [],
  )

  const handleAskFix = useCallback(() => {
    const summary = fatalErrors
      .slice(0, 3)
      .map((e) => (e.statementId ? `[${e.statementId}] ${e.message}` : e.message))
      .join("; ")
    callbacksRef.current.onSend?.(
      `Please regenerate the OpenUI visual above so it renders cleanly. Details: ${summary}`,
    )
  }, [fatalErrors])

  const versionPart =
    typeof specVersion === "string" || typeof specVersion === "number" ? String(specVersion) : ""
  const resetKey = `${visualId ?? "inline"}:${versionPart}:${repairedCode.length}`

  const renderEngine = (
    <Renderer
      response={repairedCode}
      library={kikoOpenUILibrary}
      isStreaming={isStreaming}
      toolProvider={toolProvider}
      initialState={liveState}
      onStateUpdate={handleStateUpdate}
      onAction={handleAction}
      onError={handleErrors}
    >
      <Renderer.QueryLoading>
        <div ref={observeVisibleAnimation} className="live-tool-shine mb-2 w-fit text-footnote text-secondary">
          <span>Loading live data…</span>
        </div>
      </Renderer.QueryLoading>
      <Renderer.QueryError>
        <div className="mb-2 flex items-center justify-between gap-2 rounded-[var(--viz-radius-control,8px)] border border-hairline bg-[var(--viz-surface-block)] px-3 py-2 text-caption text-secondary">
          <span>Couldn&apos;t load live data.</span>
          <Renderer.Retry className="inline-flex h-6 cursor-pointer items-center rounded-[6px] bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover">
            Retry
          </Renderer.Retry>
        </div>
      </Renderer.QueryError>
      <Renderer.Content />
    </Renderer>
  )

  const showEmptyFallback = !isStreaming && renderedEmpty && fatalErrors.length > 0

  return (
    <VisualErrorBoundary resetKey={resetKey}>
      <div
        aria-busy={isStreaming}
        data-visual-root={visualId ?? "inline"}
        data-streaming={isStreaming ? "true" : undefined}
        data-settled={justSettled && !isStreaming ? "true" : undefined}
        className={cn(
          "viz-shell group/viz my-2.5 min-w-0 max-w-[min(100%,44rem)] p-4 sm:p-5",
          everStreamedRef.current && "tk-viz-in",
          className,
        )}
      >
        {!isStreaming && !showEmptyFallback ? (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            title="Expand visual"
            aria-label="Expand visual"
            className="absolute right-3 top-3 z-10 inline-flex size-7 cursor-pointer items-center justify-center rounded-full border border-hairline bg-overlay/85 text-secondary opacity-0 backdrop-blur-md transition-[opacity,background-color,border-color,color] duration-fast hover:border-line hover:bg-raised hover:text-primary group-hover/viz:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          >
            <AppIcon icon={ArrowExpand01Icon} className="size-3.5" />
          </button>
        ) : null}

        <div className="viz-content @container" ref={rootRef}>
          <MotionConfig reducedMotion="user">{renderEngine}</MotionConfig>
        </div>

        {isStreaming ? (
          repairedCode ? (
            <VisualPending className="pointer-events-none absolute inset-x-4 bottom-2 pb-0 sm:inset-x-5" />
          ) : (
            <VisualPending className="py-1" />
          )
        ) : null}

        {showEmptyFallback ? (
          <div className="flex flex-col gap-2 text-footnote text-secondary">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-primary">Visual couldn&apos;t be displayed</span>
              {onSend ? (
                <button
                  type="button"
                  onClick={handleAskFix}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--viz-radius-control,8px)] bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover"
                >
                  <AppIcon icon={SparklesIcon} className="size-3.5 text-[var(--yk-a-300)]" />
                  <span>Regenerate</span>
                </button>
              ) : null}
            </div>
            <details>
              <summary className="cursor-pointer select-none text-caption text-muted hover:text-secondary">
                Inspect source
              </summary>
              {fatalErrors.length > 0 ? (
                <ul className="mt-2 space-y-1 rounded-[var(--viz-radius-control,8px)] border border-hairline bg-sunken p-2.5 font-mono text-2xs text-secondary">
                  {fatalErrors.slice(0, 5).map((err, idx) => (
                    <li key={idx}>
                      {err.statementId ? `[${err.statementId}] ` : ""}
                      {err.message}
                    </li>
                  ))}
                </ul>
              ) : null}
              <pre className="mt-2 max-h-48 overflow-auto rounded-[var(--viz-radius-control,8px)] border border-hairline bg-sunken p-2.5 font-mono text-2xs text-secondary tk-scroll">
                {code}
              </pre>
            </details>
          </div>
        ) : null}
      </div>

      {expanded && typeof document !== "undefined"
        ? createPortal(
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Expanded visual"
              onClick={() => setExpanded(false)}
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="viz-shell relative max-h-[88vh] w-[min(94vw,68rem)] overflow-y-auto p-5 sm:p-6 shadow-modal tk-scroll"
              >
                <div className="mb-3 flex items-center justify-end">
                  <button
                    type="button"
                    onClick={() => setExpanded(false)}
                    aria-label="Close expanded visual"
                    className="inline-flex size-7 cursor-pointer items-center justify-center rounded-full border border-hairline bg-overlay text-secondary transition-colors duration-fast hover:border-line hover:bg-raised hover:text-primary"
                  >
                    <AppIcon icon={Cancel01Icon} className="size-4" />
                  </button>
                </div>
                <div className="viz-content @container">
                  <MotionConfig reducedMotion="user">{renderEngine}</MotionConfig>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </VisualErrorBoundary>
  )
}

function LegacyVisualFallback({
  title,
  source,
  label = "Legacy visual",
  className,
}: {
  readonly title?: string
  readonly source: string
  readonly label?: string
  readonly className?: string
}) {
  return (
    <div
      className={cn(
        "viz-shell my-2 max-w-[min(100%,44rem)] overflow-hidden p-4 text-footnote text-secondary",
        className,
      )}
    >
      <div className="font-medium text-primary">{title || label}</div>
      <details className="mt-1.5">
        <summary className="cursor-pointer select-none text-caption text-secondary hover:text-primary">
          View specification
        </summary>
        <pre className="mt-2 max-h-56 overflow-auto rounded-[var(--viz-radius-control,8px)] border border-hairline bg-sunken p-2.5 font-mono text-2xs text-secondary tk-scroll">
          {source}
        </pre>
      </details>
    </div>
  )
}

export interface LiveVisualCardProps extends VisualActionCallbacks {
  readonly surface: SurfaceDocument
  readonly className?: string
}

/**
 * Granular live-updating visual card: subscribes ONLY to `useVisualById(surface.id)` so
 * server `surface.updated` pushes re-render this single card with 0 side-effects on
 * LeftSidebar, RightSidebar, or sibling transcript rows.
 */
export function LiveVisualCard({
  surface,
  onSend,
  onOpenFile,
  className,
}: LiveVisualCardProps) {
  const liveDoc = useVisualById(surface.id)
  const effective = liveDoc && liveDoc.version >= surface.version ? liveDoc : surface

  const fallbackSource = useMemo(() => {
    try {
      return JSON.stringify(effective.visualSpec ?? { layout: effective.layout, data: effective.data }, null, 2)
    } catch {
      return ""
    }
  }, [effective])

  if (isOpenUICode(effective.openui)) {
    return (
      <VisualRenderer
        code={effective.openui}
        initialState={effective.data}
        specVersion={effective.version}
        visualId={effective.id}
        isStreaming={Boolean(effective.streaming)}
        onSend={onSend}
        onOpenFile={onOpenFile}
        className={className}
      />
    )
  }

  if (effective.streaming) return <VisualPending framed label={effective.title ? `Building ${effective.title}…` : undefined} />

  return (
    <LegacyVisualFallback
      title={effective.title}
      source={fallbackSource}
      label="Historical visual"
      className={className}
    />
  )
}

export interface InlineVisualBlockProps extends VisualActionCallbacks {
  readonly code: string
  readonly language?: string
  readonly isStreaming?: boolean
}

/**
 * Renders inline ```openui / ```openui-lang fenced blocks with true token-by-token
 * progressive streaming via @openuidev/react-lang, and gracefully degrades historical
 * JSON ```visual / ```json-render blocks in old transcripts.
 */
export function InlineVisualBlock({
  code,
  language = "openui",
  isStreaming = false,
  onSend,
  onOpenFile,
}: InlineVisualBlockProps) {
  const trimmed = code.trim()
  const looksLikeLegacyJson = trimmed.startsWith("{")

  const parsed = useMemo(() => {
    try {
      if (isStreaming) return {}
      return parseInlineVisualBlock(code, language)
    } catch {
      return {}
    }
  }, [code, language, isStreaming])

  if (!looksLikeLegacyJson && (isStreaming || isOpenUICode(trimmed))) {
    return (
      <VisualRenderer
        code={code}
        isStreaming={isStreaming}
        onSend={onSend}
        onOpenFile={onOpenFile}
      />
    )
  }

  if (isStreaming) return <VisualPending framed />

  if (parsed.openui) {
    return (
      <VisualRenderer
        code={parsed.openui}
        specVersion={parsed.openui.length}
        isStreaming={false}
        onSend={onSend}
        onOpenFile={onOpenFile}
      />
    )
  }

  return (
    <LegacyVisualFallback
      label={language.startsWith("openui") ? "Visual source" : "Historical JSON visual"}
      source={code}
    />
  )
}
