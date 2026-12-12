import { m, msg } from "@kiko/client/i18n"

export function TypingBubble() {
  return (
    <div role="status" aria-label={m(msg("Thinking"))} data-typing="" data-tail="true" className="tk-bubble-agent">
      <i aria-hidden="true" />
      <i aria-hidden="true" />
      <i aria-hidden="true" />
    </div>
  )
}
