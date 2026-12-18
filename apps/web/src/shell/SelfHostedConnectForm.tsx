import { Alert02Icon, ServerStack01Icon } from "@hugeicons/core-free-icons"
import { useState } from "react"
import { keyFromSignInLink } from "~/backend/server-session"
import { AppIcon } from "~/components/ui/huge-icon"
import { connectSelfHostedBackend } from "~/lib/cloudflare-onboarding"

/**
 * Connecting a Kiko server by its address: one the user already runs at a public HTTPS address (behind a reverse proxy
 * or a tunnel), instead of the setup command. app.kiko.works reaches it from the cloud; pasting the sign-in link the
 * server prints fills in both fields.
 */
export function SelfHostedConnectForm({
  getToken,
  onConnected,
  onBack,
  backLabel,
}: {
  readonly getToken: () => Promise<string | null>
  readonly onConnected: () => void
  readonly onBack: () => void
  readonly backLabel: string
}) {
  const [origin, setOrigin] = useState("")
  const [accessKey, setAccessKey] = useState("")
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const changeOrigin = (value: string) => {
    const linkKey = keyFromSignInLink(value)
    if (linkKey !== null) {
      setOrigin(value.slice(0, value.indexOf("#")))
      setAccessKey(linkKey)
      return
    }
    setOrigin(value)
  }

  const connect = async () => {
    if (!origin.trim() || !accessKey.trim()) {
      setError("Enter your server's address and its access key.")
      return
    }
    setError(null)
    setConnecting(true)
    try {
      const token = await getToken()
      if (!token) throw new Error("Sign in first to connect your server.")
      await connectSelfHostedBackend(token, origin, accessKey)
      onConnected()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault()
        void connect()
      }}
    >
      <p className="m-0 text-footnote text-secondary">
        Enter the public HTTPS address of a Kiko server you run behind a reverse proxy or a tunnel, and the access key it
        printed. Pasting its sign-in link fills in both.
      </p>
      <label className="flex h-10 items-center rounded-[var(--yk-radius-pill)] bg-field px-3 transition-colors duration-base focus-within:bg-raised">
        <input
          type="url"
          inputMode="url"
          autoComplete="url"
          spellCheck={false}
          value={origin}
          onChange={(event) => changeOrigin(event.target.value)}
          placeholder="https://kiko.example.com"
          aria-label="Server address"
          className="w-full border-0 bg-transparent font-mono text-footnote text-primary placeholder:text-muted focus:outline-none"
        />
      </label>
      <label className="flex h-10 items-center rounded-[var(--yk-radius-pill)] bg-field px-3 transition-colors duration-base focus-within:bg-raised">
        <input
          type="password"
          autoComplete="off"
          value={accessKey}
          onChange={(event) => setAccessKey(event.target.value)}
          placeholder="Access key"
          aria-label="Access key"
          className="w-full border-0 bg-transparent font-mono text-footnote text-primary placeholder:text-muted focus:outline-none"
        />
      </label>
      <button
        type="submit"
        disabled={connecting}
        className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:cursor-default disabled:opacity-45"
      >
        <AppIcon icon={ServerStack01Icon} size={15} strokeWidth={1.5} />
        {connecting ? "Checking your server…" : "Connect server"}
      </button>
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
          <AppIcon icon={Alert02Icon} size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
          <span>{error}</span>
        </div>
      )}
      <button
        type="button"
        onClick={onBack}
        className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-secondary hover:bg-hover hover:text-primary"
      >
        {backLabel}
      </button>
    </form>
  )
}
