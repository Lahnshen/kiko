import { ArrowTurnBackwardIcon, RefreshIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { Component, type ErrorInfo, type ReactNode } from "react"
import { chunkLoadState, isChunkLoadError } from "~/lib/chunkReloadGuard"
import { reloadPage } from "~/lib/reload"

export interface ErrorBoundaryProps {
  readonly children: ReactNode
  readonly resetKey?: string | number
  readonly variant?: "page" | "panel" | "inline" | "silent"
  readonly label?: string
  readonly fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode)
  readonly onError?: (error: Error, info: ErrorInfo) => void
}

interface ErrorBoundaryState {
  readonly error: Error | null
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(typeof error === "string" ? error : "Unexpected render error"),
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ""}]`, error, info)
    this.props.onError?.(error, info)
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  private readonly reset = (): void => {
    this.setState({ error: null })
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    const { fallback, variant = "inline", label } = this.props
    if (typeof fallback === "function") return fallback(error, this.reset)
    if (fallback !== undefined) return fallback
    if (variant === "silent") return null

    const chunkError = isChunkLoadError(error)
    const title = chunkError
      ? "Part of Yuki didn't load"
      : label
        ? `Couldn't render ${label}`
        : "Something went wrong"
    const detail = chunkError
      ? chunkLoadState.reloadScheduled ? "Yuki was updated. Reloading…" : "A file didn't download. Check your connection, then reload."
      : error.message || "An unexpected error occurred."

    if (variant === "page") {
      return (
        <div className="flex min-h-full flex-1 items-center justify-center p-6">
          <div className="w-full max-w-md rounded-xl bg-fill-ghost-hover p-6 text-center">
            <h2 className="m-0 font-title text-heading font-normal text-primary">{title}</h2>
            <p className="mt-2 mb-5 break-words text-footnote text-secondary">{detail}</p>
            <div className="flex items-center justify-center gap-2">
              {chunkError ? (
                <button
                  type="button"
                  onClick={() => reloadPage(chunkError ? "chunk-load-failed" : "crashed")}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-primary-cta px-3.5 text-footnote text-on-primary-cta transition-opacity duration-fast hover:opacity-90"
                >
                  <AppIcon icon={RefreshIcon} className="size-3.5" />
                  <span>Reload</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={this.reset}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-primary-cta px-3.5 text-footnote text-on-primary-cta transition-opacity duration-fast hover:opacity-90"
                  >
                    <AppIcon icon={ArrowTurnBackwardIcon} className="size-3.5" />
                    <span>Try again</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => reloadPage(chunkError ? "chunk-load-failed" : "crashed")}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-ghost-selected px-3.5 text-footnote text-primary transition-colors duration-fast hover:bg-fill-control"
                  >
                    <AppIcon icon={RefreshIcon} className="size-3.5" />
                    <span>Reload</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )
    }

    if (variant === "panel") {
      return (
        <div className="flex h-full min-h-40 flex-col items-center justify-center gap-3 p-5 text-center">
          <div className="text-body font-medium text-primary">{title}</div>
          <p className="m-0 max-w-xs break-words text-caption text-secondary">{detail}</p>
          <button
            type="button"
            onClick={chunkError ? () => reloadPage("chunk-load-failed") : this.reset}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-ghost-selected px-3 text-caption text-primary hover:bg-fill-control"
          >
            {chunkError ? <AppIcon icon={RefreshIcon} className="size-3" /> : <AppIcon icon={ArrowTurnBackwardIcon} className="size-3" />}
            <span>{chunkError ? "Reload" : "Try again"}</span>
          </button>
        </div>
      )
    }

    return (
      <div className="my-1.5 flex items-center justify-between gap-3 rounded-lg bg-fill-ghost-hover px-3 py-2 text-caption">
        <div className="min-w-0">
          <div className="font-medium text-primary">{title}</div>
          <div className="truncate text-secondary">{detail}</div>
        </div>
        <button
          type="button"
          onClick={chunkError ? () => reloadPage("chunk-load-failed") : this.reset}
          className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-fill-ghost-selected px-2.5 text-caption text-primary hover:bg-fill-control"
        >
          {chunkError ? <AppIcon icon={RefreshIcon} className="size-3" /> : <AppIcon icon={ArrowTurnBackwardIcon} className="size-3" />}
          <span>{chunkError ? "Reload" : "Retry"}</span>
        </button>
      </div>
    )
  }
}
