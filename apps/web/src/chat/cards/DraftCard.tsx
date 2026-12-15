import { Copy01Icon, Mail01Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useState } from "react"
import { Button } from "~/components/ui/button"
import { Input, Textarea } from "~/components/ui/controls"
import { behavior } from "~/lib/behavior"
import { writeTextToClipboard } from "~/lib/clipboard"
import { sendMessage } from "~/state/app-store"

export interface DraftCardProps {
  readonly to?: string
  readonly subject?: string
  readonly body: string
  readonly channel?: string
  readonly sessionId?: string
  readonly onSend?: (instruction: string) => void
}

/**
 * 1:1 React port of `apps/web/src/chat/cards/draft-card.tsx` (editable To / Subject / Body,
 * Copy with checkmark ack, Discard, and Send transitioning to Sent / Discarded receipt).
 */
export const DraftCard = memo(function DraftCard({
  to: initialTo,
  subject: initialSubject,
  body: initialBody,
  channel,
  sessionId,
  onSend,
}: DraftCardProps) {
  const [to, setTo] = useState(initialTo ?? "")
  const [subject, setSubject] = useState(initialSubject ?? "")
  const [body, setBody] = useState(initialBody)
  const [copied, flashCopied] = useFlash(behavior.ackMs)
  const [status, setStatus] = useState<"idle" | "sent" | "discarded">("idle")


  const disabled = status !== "idle"
  const canSend = Boolean(onSend || sessionId)

  const handleCopy = () => {
    const text = [
      to ? `To: ${to}` : "",
      subject ? `Subject: ${subject}` : "",
      body,
    ]
      .filter(Boolean)
      .join("\n\n")
    void writeTextToClipboard(text, {
      target: "draft",
      unavailable: "Clipboard is unavailable.",
      failure: "Couldn't copy draft.",
    }).then(
      () => {
        flashCopied(true)
      },
      () => undefined,
    )
  }

  const handleSend = () => {
    if (!canSend || disabled) return
    setStatus("sent")
    const parts = [
      "Send this draft as edited:",
      to ? `To: ${to}` : "",
      subject ? `Subject: ${subject}` : "",
      body,
    ].filter(Boolean)
    const instruction = parts.join("\n")
    if (onSend) {
      onSend(instruction)
    } else if (sessionId) {
      void sendMessage(sessionId, instruction)
    }
  }

  const handleDiscard = () => {
    if (disabled) return
    setStatus("discarded")
  }

  return (
    <section className="w-full max-w-190 min-w-0 rounded-xl bg-fill-card p-2.5">
      <div className="flex flex-col overflow-hidden rounded-lg bg-surface-panel shadow-sm">
        <p className="flex items-center gap-1.5 px-4 py-2.5 text-caption font-medium text-secondary">
          <AppIcon icon={Mail01Icon} className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{channel || "Draft"}</span>
        </p>

        {initialSubject !== undefined ? (
          <div className="bg-neutral px-4 py-2">
            <Input
              bare
              aria-label="Subject"
              value={subject}
              disabled={disabled}
              placeholder="Subject"
              onChange={(event) => setSubject(event.currentTarget.value)}
              className="py-0.5 font-semibold text-primary"
            />
          </div>
        ) : null}

        {initialTo !== undefined ? (
          <label className="flex items-baseline gap-3 px-4 py-2">
            <span className="w-6 shrink-0 text-caption text-secondary">To</span>
            <Input
              bare
              value={to}
              disabled={disabled}
              placeholder="name@example.com"
              onChange={(event) => setTo(event.currentTarget.value)}
              className="min-w-0 flex-1 py-0.5 text-primary"
            />
          </label>
        ) : null}

        <div className="bg-neutral px-4 py-3">
          <Textarea
            bare
            aria-label="Message"
            rows={4}
            value={body}
            disabled={disabled}
            onChange={(event) => setBody(event.currentTarget.value)}
            className="max-h-80 min-h-24 text-primary"
          />
        </div>
      </div>

      <div className="flex items-center gap-2 pt-2.5 pb-0.5">
        <Button type="button" size="xs" variant="ghost" onClick={handleCopy}>
          {copied ? (
            <AppIcon icon={Tick02Icon} className="size-3.5" aria-hidden="true" />
          ) : (
            <AppIcon icon={Copy01Icon} className="size-3.5" aria-hidden="true" />
          )}
          <span>{copied ? "Copied" : "Copy"}</span>
        </Button>
        <span className="flex-1" />
        {status === "idle" ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="rounded-full"
              onClick={handleDiscard}
            >
              Discard
            </Button>
            {canSend ? (
              <Button
                type="button"
                size="sm"
                variant="primary"
                className="rounded-full"
                onClick={handleSend}
              >
                Send
              </Button>
            ) : null}
          </>
        ) : (
          <span className="px-2 text-caption text-secondary">
            {status === "sent" ? "Sent" : "Discarded"}
          </span>
        )}
      </div>
    </section>
  )
})
