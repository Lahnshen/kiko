import { LinkSquare02Icon, MinusSignIcon, SecurityCheckIcon, Tick02Icon, ViewIcon, ViewOffIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useId, useMemo, useRef, useState, type FormEvent } from "react"
import type { OrchestrationV2TurnItem } from "@kiko/client/contracts/index"
import { WorkLogRow } from "~/components/chat/TimelineWorkLog"
import { Button, buttonClass } from "~/components/ui/button"
import { callBackend } from "~/backend/calls"
import { cn } from "~/lib/utils"
import { answerAsk } from "~/state/app-store"

export type SecretRequestItem = Extract<OrchestrationV2TurnItem, { type: "secret_request" }>

export interface SecretRequestCardProps {
  readonly sessionId: string
  readonly item: SecretRequestItem
}

/** T3 Code's `secretRequestDisplay`: a settled request reads as one receipt line, "KEY · Saved". */
const receiptLabel = (status: SecretRequestItem["secretStatus"]): string =>
  status === "saved" ? "Saved" : status === "declined" ? "Declined" : "Request ended"

/** Only http:/https: web origins are rendered beside a secret input — never javascript: or data:. */
function parseSafeOriginLink(raw: string | undefined): { readonly href: string; readonly host: string } | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return { href: parsed.href, host: parsed.host }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 1:1 React port of T3 Code's `SecretRequestCard` + `apps/web/src/chat/cards/secret-card.tsx`.
 * Settled items render as a single `<WorkLogRow>` receipt; pending items render an inline vault form.
 */
export const SecretRequestCard = memo(function SecretRequestCard({
  sessionId,
  item,
}: SecretRequestCardProps) {
  // A receipt that settles while the card is on screen fades in; one that was already settled is simply there.
  const startedPendingRef = useRef(item.secretStatus === "pending")

  if (item.secretStatus !== "pending") {
    return <SecretReceipt item={item} enter={startedPendingRef.current} />
  }

  return <PendingSecretForm sessionId={sessionId} item={item} />
})

function SecretReceipt({
  item,
  enter,
}: {
  readonly item: SecretRequestItem
  readonly enter: boolean
}) {
  return (
    <div className={cn(enter && "transition-opacity duration-snap ease-out starting:opacity-0")}>
      <WorkLogRow
        itemType={item.type}
        icon={
          item.secretStatus === "saved" ? (
            <AppIcon icon={Tick02Icon} className="size-3.5 text-secondary" aria-hidden="true" />
          ) : (
            <AppIcon icon={MinusSignIcon} className="size-3.5 text-secondary" aria-hidden="true" />
          )
        }
        label={
          <span className="flex min-w-0 text-body text-secondary">
            <span className="min-w-0 truncate">{item.label}</span>
            <span className="shrink-0">&nbsp;· {receiptLabel(item.secretStatus)}</span>
          </span>
        }
      />
    </div>
  )
}

function PendingSecretForm({
  sessionId,
  item,
}: {
  readonly sessionId: string
  readonly item: SecretRequestItem
}) {
  const inputId = useId()
  const errorId = useId()
  const privacyId = useId()
  const [value, setValue] = useState("")
  const [revealed, setRevealed] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fieldRef = useRef<HTMLInputElement | null>(null)
  // Enter and a click can both submit before the first answer lands.
  const inFlightRef = useRef(false)

  const link = useMemo(() => parseSafeOriginLink(item.url), [item.url])
  const vaultOrigin = useMemo(
    () => parseSafeOriginLink(item.origin)?.href ?? link?.href ?? "",
    [item.origin, link],
  )
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId

  const decline = () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    void answerAsk(sessionId, "declined", { askId: item.id })
      .catch(() => {
        setError("Couldn’t decline the request. Try again.")
      })
      .finally(() => {
        inFlightRef.current = false
        setSubmitting(false)
      })
  }

  const save = async () => {
    const typed = value
    if (inFlightRef.current || !typed.trim()) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    // A password field that leaves the page with text in it can prompt to save a login, so it empties first.
    setValue("")
    try {
      await callBackend("vault.set", {
        name: item.vaultName ?? item.placeholder ?? item.label,
        value: typed,
        description: item.reason,
        scopes: "",
        origin: vaultOrigin,
      })
      await answerAsk(sessionId, "stored", { askId: item.id })
    } catch {
      setValue(typed)
      setError("Couldn’t save it. Try again.")
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void save()
  }

  return (
    <form
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface-panel p-4"
      autoComplete="off"
      onSubmit={handleSubmit}
      // On click, not pointerdown, and never over a text selection, so the reason can still be copied.
      onClick={(event) => {
        if (!(event.target instanceof Element) || event.target.closest("input, button, a")) return
        if (window.getSelection()?.isCollapsed === false) return
        fieldRef.current?.focus()
      }}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={inputId} className="text-body font-medium text-primary wrap-anywhere">
          {item.label}
        </label>
        {/* The reason's line is held from the first frame, so its text arriving never moves the field. */}
        <p className="min-h-lh wrap-anywhere text-body text-secondary" dir="auto">
          {item.reason}
        </p>
      </div>

      {link ? (
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <a
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClass("secondary", "sm")}
          >
            Open {link.host}
            <AppIcon icon={LinkSquare02Icon} className="size-3.5" aria-hidden="true" />
          </a>
          <p className="font-mono text-caption wrap-anywhere text-secondary">{link.href}</p>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="flex h-7 min-w-[11rem] flex-1 items-center rounded-md bg-line-strong ps-2.5 pe-1 focus-within:ring-1 focus-within:ring-strong">
          <input
            ref={fieldRef}
            id={inputId}
            type={revealed ? "text" : "password"}
            value={value}
            disabled={submitting}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore=""
            data-lpignore="true"
            data-bwignore=""
            placeholder={item.placeholder ?? item.label}
            aria-invalid={error !== null ? "true" : undefined}
            aria-describedby={describedBy}
            onChange={(event) => {
              setValue(event.currentTarget.value)
              if (error !== null) setError(null)
            }}
            className="w-full min-w-0 bg-transparent font-mono text-base pointer-fine:text-body text-primary outline-none placeholder:text-secondary disabled:pointer-events-none disabled:opacity-disabled"
          />
          <button
            type="button"
            disabled={submitting}
            aria-label={revealed ? `Hide ${item.label}` : `Show ${item.label}`}
            aria-pressed={revealed}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setRevealed((prev) => !prev)}
            className={buttonClass("ghost", "icon-xs", "shrink-0")}
          >
            {revealed ? (
              <AppIcon icon={ViewOffIcon} className="size-3.5" aria-hidden="true" />
            ) : (
              <AppIcon icon={ViewIcon} className="size-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
        <Button type="submit" disabled={submitting || !value.trim()}>
          Save securely
        </Button>
      </div>

      {error !== null ? (
        <p
          id={errorId}
          role="alert"
          className="text-caption text-danger transition-opacity duration-snap ease-out starting:opacity-0"
        >
          {error}
        </p>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p
          id={privacyId}
          className="flex min-w-0 grow basis-52 items-center gap-1.5 text-caption text-secondary"
        >
          <AppIcon icon={SecurityCheckIcon} className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 wrap-anywhere">
            {vaultOrigin
              ? `Encrypted in your vault and only ever sent to ${vaultOrigin}.`
              : "Encrypted in your vault. The agent never sees it."}
          </span>
        </p>
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          className="ms-auto"
          disabled={submitting}
          onClick={decline}
        >
          Decline
        </Button>
      </div>
    </form>
  )
}
