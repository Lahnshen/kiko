import { VisualPending } from "~/visual/VisualPending"
import { MAIN_THREAD_ID } from "@kiko/protocol"
import { useNavigate } from "@tanstack/react-router"
import { Suspense, useCallback, useEffect } from "react"
import { ChatMarkdown } from "~/chat/markdown/ChatMarkdown"
import { Transcript } from "~/chat/transcript/Transcript"
import type { MarkdownRenderProps, OpenFileTarget, SurfaceRenderProps } from "~/chat/transcript/types"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import { loadComposer } from "~/lib/route-chunks"
import { ExclusiveSlot } from "~/packages/SlotOutlet"
import { openThread, sendMessage } from "~/state/app-store"
import { queryKeys } from "~/state/queries"
import { getQueryData } from "~/state/query-atoms"
import type { WorkspaceFile } from "~/state/workspace-source"
import { useWorkspaceStore } from "~/state/workspace-store"

/** The composer (and its model picker, attachments and banners) is its own chunk, fetched with this one at boot (B3). */
const LazyComposer = lazyChunk(() => loadComposer().then((m) => ({ default: m.Composer })))

const LazyInlineVisualBlock = lazyChunk(() =>
  import("~/visual/VisualRenderer").then((m) => ({ default: m.InlineVisualBlock })),
)
const LazyLiveVisualCard = lazyChunk(() =>
  import("~/visual/VisualRenderer").then((m) => ({ default: m.LiveVisualCard })),
)

export function ThreadScreen({ sessionId }: { readonly sessionId: string }) {
  const navigate = useNavigate()
  const openFile = useWorkspaceStore((s) => s.openFile)
  const openStoredFile = useWorkspaceStore((s) => s.openStoredFile)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- opens the session stream and marks it read in the app store for the thread this screen shows
  useEffect(() => {
    openThread(sessionId)
  }, [sessionId])

  const handleOpenThread = useCallback(
    (threadId: string) => {
      if (threadId === MAIN_THREAD_ID) {
        void navigate({ to: "/" })
      } else {
        void navigate({ to: "/c/$id", params: { id: threadId } })
      }
    },
    [navigate],
  )

  const handleOpenFileTarget = useCallback(
    (target: OpenFileTarget) => {
      const files = getQueryData<readonly WorkspaceFile[]>(queryKeys.files) ?? []
      if (target.id) {
        const stored = files.find((f) => f.id === target.id)
        if (stored || !target.path) {
          openStoredFile(
            {
              fileId: target.id,
              name: target.title ?? stored?.name ?? target.id,
              mime: target.mime ?? stored?.mime,
              size: stored?.size,
            },
            "kept",
          )
          return
        }
      }
      if (target.path) {
        const raw = target.path.trim()
        const looksLikePath = raw.includes("/") || raw.includes(".")
        if (!looksLikePath) {
          const stored = files.find((f) => f.id === raw)
          openStoredFile(
            {
              fileId: stored?.id ?? raw,
              name: target.title ?? stored?.name ?? raw,
              mime: target.mime ?? stored?.mime,
              size: stored?.size,
            },
            "kept",
          )
          return
        }
        openFile({ source: "workspace", path: raw }, "kept")
      }
    },
    [openFile, openStoredFile],
  )

  const handleOpenMarkdownFile = useCallback(
    (fileIdOrPath: string, label: string) => {
      const trimmed = fileIdOrPath.trim()
      if (!trimmed) return
      const files = getQueryData<readonly WorkspaceFile[]>(queryKeys.files) ?? []
      const stored = files.find((f) => f.id === trimmed)
      if (stored) {
        openStoredFile(
          {
            fileId: stored.id,
            name: label || stored.name,
            mime: stored.mime,
            size: stored.size,
          },
          "kept",
        )
        return
      }
      if (trimmed.startsWith("/api/files/")) {
        const extractedId = trimmed.slice("/api/files/".length).split(/[?#]/)[0] ?? ""
        if (extractedId) {
          openStoredFile({ fileId: extractedId, name: label || extractedId }, "kept")
          return
        }
      }
      if (trimmed.includes("/") || trimmed.includes(".")) {
        openFile({ source: "workspace", path: trimmed }, "kept")
        return
      }
      openStoredFile({ fileId: trimmed, name: label || trimmed }, "kept")
    },
    [openFile, openStoredFile],
  )

  const renderMarkdown = useCallback(
    (props: MarkdownRenderProps) => (
      <ChatMarkdown
        text={props.content}
        isStreaming={props.isStreaming}
        side={props.side ?? "agent"}
        className={props.className}
        lineBreaks={props.lineBreaks}
        onSend={(msg) => void sendMessage(sessionId, msg)}
        onOpenFile={handleOpenMarkdownFile}
        onOpenThread={handleOpenThread}
        onOpenImage={props.onOpenImage}
        renderVisual={(code, streaming, idx, lang) => (
          <ErrorBoundary variant="inline" label="visual">
            <Suspense
              key={`visual:${idx}`}
              fallback={<VisualPending framed />}
            >
              <LazyInlineVisualBlock
                code={code}
                language={lang}
                isStreaming={streaming}
                onSend={(msg) => void sendMessage(sessionId, msg)}
                onOpenFile={handleOpenFileTarget}
              />
            </Suspense>
          </ErrorBoundary>
        )}
      />
    ),
    [handleOpenFileTarget, handleOpenMarkdownFile, handleOpenThread, sessionId],
  )

  const renderComposer = useCallback(
    (id: string) => (
      <Suspense
        fallback={
          <div
            aria-hidden="true"
            data-l0-hold=""
            className="chat-composer-lane w-full pb-[calc(12px+env(safe-area-inset-bottom,0px))]"
          >
            <div className="mx-auto w-full max-w-[var(--chat-content-max-width)]">
              <div className="flex h-[44px] w-full items-center justify-between rounded-[22px] bg-composer ps-4 pe-[7px]">
                <span className="text-body text-muted">Message Yuki</span>
                <span className="size-[30px] rounded-full bg-control" />
              </div>
              <div className="mt-1.5 h-7 px-1.5" />
            </div>
          </div>
        }
      >
        <ExclusiveSlot name="chat.composer" props={{ sessionId: id }}>
          <LazyComposer sessionId={id} />
        </ExclusiveSlot>
      </Suspense>
    ),
    [],
  )

  const renderSurface = useCallback(
    (props: SurfaceRenderProps) => (
      <ErrorBoundary variant="inline" label="visual">
        <Suspense
          fallback={<VisualPending framed />}
        >
          <LazyLiveVisualCard
            surface={props.surface}
            onSend={(msg) => void sendMessage(props.sessionId, msg)}
            onOpenFile={handleOpenFileTarget}
          />
        </Suspense>
      </ErrorBoundary>
    ),
    [handleOpenFileTarget],
  )

  return (
    <ExclusiveSlot name="chat.transcript" props={{ sessionId }}>
      <Transcript
        sessionId={sessionId}
        renderMarkdown={renderMarkdown}
        renderComposer={renderComposer}
        renderSurface={renderSurface}
        onOpenFile={handleOpenFileTarget}
        onOpenThread={handleOpenThread}
      />
    </ExclusiveSlot>
  )
}
