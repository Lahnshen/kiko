/** @jsx _h */
import type { TockSlotProps } from "@tock/package-sdk/client"
import { useTockSdk } from "@tock/sdk"
import {
  formatProseTimestamp,
  resolveStreamedProseSettings,
  splitProseParagraphs,
  type StreamedProseMessageProps,
} from "./shared"

interface HostReactRuntime {
  readonly react?: {
    readonly createElement: (
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ) => unknown
  }
}

function _h(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown {
  const runtime = (globalThis as { readonly __TOCK_UI_RUNTIME__?: HostReactRuntime }).__TOCK_UI_RUNTIME__
  if (runtime?.react?.createElement) {
    return runtime.react.createElement(type, props, ...children)
  }
  return { type, props: { ...props, children } }
}

export function StreamedProseMessage(input: TockSlotProps<StreamedProseMessageProps>): unknown {
  const sdk = useTockSdk()
  const settings = resolveStreamedProseSettings(sdk.usePackageSettings())
  const role = input.props?.role === "user" ? "user" : "assistant"
  const text = typeof input.props?.text === "string" ? input.props.text : ""
  const isStreaming = Boolean(input.props?.isStreaming)
  const timestampText = settings.showTimestamp ? formatProseTimestamp(input.props?.timestamp) : ""
  const paragraphs = splitProseParagraphs(text)

  return (
    <article
      data-tock-package="@tock/streamed-prose"
      data-slot="chat.message"
      data-role={role}
      data-streaming={String(isStreaming)}
      style={{
        maxWidth: `${settings.maxWidthCh}ch`,
        margin: role === "user" ? "20px 0 8px" : "8px 0 24px",
        padding: role === "user" ? "0 0 8px" : "0",
        borderBottom: role === "user" ? "1px solid var(--border)" : "none",
        color: "var(--foreground)",
        fontFamily: "var(--font-sans)",
        lineHeight: 1.7,
        fontSize: role === "user" ? "15px" : "16px",
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: "6px",
          fontSize: "11px",
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          color: "var(--muted-foreground)",
        }}
      >
        <span>{role === "user" ? "Prompt" : "Response"}</span>
        {timestampText ? <time>{timestampText}</time> : null}
      </header>
      <div>
        {paragraphs.length > 0 ? (
          paragraphs.map((paragraph, idx) => (
            <p key={idx} style={{ margin: idx === 0 ? "0" : "12px 0 0", whiteSpace: "pre-wrap" }}>
              {paragraph}
            </p>
          ))
        ) : (
          <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{text}</p>
        )}
        {isStreaming ? (
          <span
            aria-label="Streaming"
            style={{
              display: "inline-block",
              marginLeft: "4px",
              color: "var(--primary)",
            }}
          >
            ▍
          </span>
        ) : null}
      </div>
    </article>
  )
}
