import { Alert02Icon, Key01Icon } from "@hugeicons/core-free-icons"
import { useEffect, useState } from "react"
import { reconnectNow } from "~/backend/calls"
import { signInToServer, takeKeyFromLocation } from "~/backend/server-session"
import { AppIcon } from "~/components/ui/huge-icon"
import { useConnection } from "~/state/app-store"

type Attempt = { readonly status: "idle" } | { readonly status: "signing_in" } | { readonly status: "failed"; readonly message: string }

/** Spends one access key on a session cookie, then has the supervisor dial the server again. */
function signIn(accessKey: string, setAttempt: (attempt: Attempt) => void, onSignedIn: () => void): void {
  setAttempt({ status: "signing_in" })
  signInToServer(accessKey).then(
    () => {
      setAttempt({ status: "idle" })
      onSignedIn()
      reconnectNow()
    },
    (error: unknown) => setAttempt({ status: "failed", message: error instanceof Error ? error.message : String(error) }),
  )
}

const noop = () => {}

/**
 * The access-key sign-in of a self-hosted Kiko server, which serves this app on its own address. It opens when the
 * server refuses the browser (no session yet, or the key was rotated), and signs in by itself once from the
 * `#kiko-key=` link the server prints on first start.
 */
export function ServerSignIn() {
  const connection = useConnection()
  const [draft, setDraft] = useState("")
  const [attempt, setAttempt] = useState<Attempt>({ status: "idle" })

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a sign-in link's key in the URL fragment is spent once on load and removed from the address
  useEffect(() => {
    const key = takeKeyFromLocation()
    if (key !== null) signIn(key, setAttempt, noop)
  }, [])

  // Shown only while the server refuses this browser: a stale link's key never covers a session that works.
  if (connection._tag !== "Blocked" || connection.error.reason !== "unauthorized") return null

  return (
    <div
      data-server-sign-in=""
      className="fixed inset-0 z-[60] flex items-center justify-center overflow-y-auto bg-page/85 px-4 backdrop-blur-md"
    >
      <form
        className="w-full max-w-[400px] rounded-[var(--yk-radius-modal)] bg-overlay px-7 pt-7 pb-6 shadow-modal"
        onSubmit={(event) => {
          event.preventDefault()
          if (draft.trim()) signIn(draft, setAttempt, () => setDraft(""))
        }}
      >
        <h1 className="m-0 font-title text-title font-normal text-primary">Sign in to your server</h1>
        <p className="mt-1.5 mb-5 text-body text-secondary">
          Enter the access key this Kiko server printed when it first started. Its <code className="font-mono text-footnote">key</code>{" "}
          command shows it again.
        </p>
        <label className="flex h-10 items-center rounded-[var(--yk-radius-pill)] bg-field px-3 transition-colors duration-base focus-within:bg-raised">
          <input
            type="password"
            autoComplete="current-password"
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Access key"
            aria-label="Access key"
            className="w-full border-0 bg-transparent font-mono text-footnote text-primary placeholder:text-muted focus:outline-none"
          />
        </label>
        <button
          type="submit"
          disabled={!draft.trim() || attempt.status === "signing_in"}
          className="mt-2.5 inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:cursor-default disabled:opacity-45"
        >
          <AppIcon icon={Key01Icon} size={15} strokeWidth={1.5} />
          {attempt.status === "signing_in" ? "Signing in…" : "Sign in"}
        </button>
        {attempt.status === "failed" && (
          <div role="alert" className="mt-3 flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
            <AppIcon icon={Alert02Icon} size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
            <span>{attempt.message}</span>
          </div>
        )}
      </form>
    </div>
  )
}
