import { Alert02Icon } from "@hugeicons/core-free-icons"
import type { ComputerMode, ComputerSettings, ComputerSettingsPatch, DeviceInfo, HostInfo, HostPlatform } from "@kiko/protocol/host"
import { keyFingerprint } from "@kiko/protocol/tunnel"
import { useEffect, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { Switch } from "~/components/ui/controls"
import { getHostInfo, listDevices, removeDevice, updateComputerSettings } from "~/backend/host-api"
import { forgetDevice, loadDevice } from "~/backend/tunnel/device-keys"
import { useTunnelSnapshot } from "~/backend/tunnel/manager"
import { reloadPage } from "~/lib/reload"

const PLATFORM_LABEL: Record<HostPlatform, string> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
}

const FORMAT_DATE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" }

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, FORMAT_DATE)
}

function relativeTime(timestamp: number): string {
  const diffMs = Math.max(0, Date.now() - timestamp)
  if (diffMs < 60_000) return "just now"
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h ago`
  if (diffMs < 30 * 86_400_000) return `${Math.floor(diffMs / 86_400_000)}d ago`
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

const errorText = (error: unknown): string => {
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code
    if (code === "no_device" || code === "unauthorized") {
      return "This browser is no longer connected to your server. Reload to connect it again."
    }
    if (code === "server_unverified") return "Could not confirm this is your server. Reload and try again."
    return error.message
  }
  return String(error)
}

interface LoadedHost {
  readonly info: HostInfo
  readonly devices: readonly DeviceInfo[]
  /** Fingerprint of this browser's device key, when it has one. */
  readonly fingerprint: string | null
}

const MODES: readonly { readonly id: ComputerMode; readonly label: string }[] = [
  { id: "ask", label: "Ask me before each command or file change" },
  { id: "auto", label: "Run without asking" },
]

/**
 * "This computer" and the browsers allowed to reach it, for a server linked with the setup command. Everything the
 * component calls runs through the encrypted tunnel, so it only shows anything once that tunnel is open.
 */
export function ThisComputerSettings() {
  const snapshot = useTunnelSnapshot()
  const open = snapshot.status === "open"
  const relayId = snapshot.relayId

  const [data, setData] = useState<LoadedHost | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [browsersError, setBrowsersError] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads the computer's settings and browser list from the server once the encrypted tunnel is open
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoadError(null)
    void (async () => {
      try {
        const [info, devices, device] = await Promise.all([
          getHostInfo(),
          listDevices(),
          relayId ? loadDevice(relayId) : Promise.resolve(null),
        ])
        const fingerprint = device ? await keyFingerprint(device.publicKey) : null
        if (cancelled) return
        setData({ info, devices, fingerprint })
      } catch (error) {
        if (!cancelled) setLoadError(errorText(error))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, relayId, attempt])

  if (!open) {
    return <p className="mt-6 mb-0 text-footnote text-muted">Connecting to your server…</p>
  }
  if (loadError) {
    return (
      <div className="mt-6 flex items-center justify-between gap-3 rounded-[var(--yk-radius-card)] bg-field px-3.5 py-2.5 text-footnote text-primary">
        <span className="flex min-w-0 items-start gap-2">
          <AppIcon icon={Alert02Icon} size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
          <span className="min-w-0">{loadError}</span>
        </span>
        <button
          type="button"
          onClick={() => {
            setLoadError(null)
            setAttempt((n) => n + 1)
          }}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover"
        >
          Try again
        </button>
      </div>
    )
  }
  if (!data) {
    return <p className="mt-6 mb-0 text-footnote text-muted">Connecting to your server…</p>
  }

  const { info, devices, fingerprint } = data
  const computer = info.computer

  const applyPatch = async (patch: ComputerSettingsPatch): Promise<ComputerSettings | null> => {
    setSettingsError(null)
    setSaving(true)
    try {
      const next = await updateComputerSettings(patch)
      setData((current) => (current ? { ...current, info: { ...current.info, computer: next } } : current))
      return next
    } catch (error) {
      setSettingsError(errorText(error))
      return null
    } finally {
      setSaving(false)
    }
  }

  const handleRemove = async (device: DeviceInfo) => {
    const isThisBrowser = fingerprint !== null && device.fingerprint === fingerprint
    const question = isThisBrowser
      ? "Remove this browser? This browser will need the setup command again to reconnect."
      : `Remove ${device.name}? It will need the setup command again to reconnect.`
    if (!window.confirm(question)) return
    setBrowsersError(null)
    setRemovingId(device.id)
    try {
      await removeDevice(device.id)
      if (isThisBrowser) {
        // This browser's key is gone on the server, so it cannot list devices again; drop it locally and reload.
        if (relayId) await forgetDevice(relayId)
        reloadPage("backend-switched")
        return
      }
      const next = await listDevices()
      setData((current) => (current ? { ...current, devices: next } : current))
    } catch (error) {
      setBrowsersError(errorText(error))
    } finally {
      setRemovingId(null)
    }
  }

  const selectMode = (mode: ComputerMode) => {
    if (mode === "auto" && computer.mode !== "auto") {
      const confirmed = window.confirm(
        `Let Yuki run commands and change files on ${info.hostname} without asking you first? Text she reads, like a web page or a file, can then steer what she runs. Choose this only on a computer you can afford to have changed.`,
      )
      if (!confirmed) return
    }
    void applyPatch({ mode })
  }

  return (
    <>
      <section className="mt-10">
        <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">This computer</h3>
        <p className="mt-0 mb-4 text-footnote text-secondary">
          {info.hostname} · {PLATFORM_LABEL[info.platform]} · {info.user}
        </p>

        <div className="flex items-center gap-8 py-3.5">
          <div className="min-w-0 flex-1">
            <span className="block text-body font-medium text-primary">Let Yuki use this computer</span>
            <p className="mt-0.5 mb-0 text-footnote text-secondary">
              Run commands and work with files on {info.hostname}, as {info.user}.
            </p>
          </div>
          <Switch
            checked={computer.enabled}
            disabled={saving}
            onCheckedChange={(next) => void applyPatch({ enabled: next })}
            aria-label="Let Yuki use this computer"
          />
        </div>

        {computer.enabled && (
          <>
            <div role="radiogroup" aria-label="When Yuki uses this computer" className="mt-2 flex flex-col gap-1">
              {MODES.map((option) => {
                const selected = computer.mode === option.id
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={saving}
                    onClick={() => selectMode(option.id)}
                    className={
                      selected
                        ? "flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--yk-radius-card)] border-0 bg-selected px-2.5 py-2 text-left [box-shadow:var(--yk-edge-top)] disabled:cursor-default disabled:opacity-45"
                        : "flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--yk-radius-card)] border-0 bg-transparent px-2.5 py-2 text-left transition-colors duration-base hover:bg-hover disabled:cursor-default disabled:opacity-45"
                    }
                  >
                    <span
                      aria-hidden="true"
                      className={
                        selected
                          ? "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full bg-[var(--yk-a-500)]"
                          : "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full shadow-[inset_0_0_0_1.5px_var(--yk-line-strong)]"
                      }
                    >
                      {selected && <span className="size-1.5 rounded-full bg-white" />}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-footnote text-primary">{option.label}</span>
                      {option.id === "auto" && (
                        <span className="text-caption text-secondary">
                          Yuki can change anything {info.user} can. Only use this if you trust what you ask her to do.
                        </span>
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
            {computer.mode === "auto" && (
              <>
                <p className="mt-1.5 mb-0 text-caption text-secondary">
                  Yuki runs commands as {info.user} without asking. Text she reads can steer what she runs.
                </p>
                <div className="flex items-center gap-8 py-3.5">
                  <div className="min-w-0 flex-1">
                    <span className="block text-body font-medium text-primary">Also when I am not watching</span>
                    <p className="mt-0.5 mb-0 text-footnote text-secondary">
                      Lets scheduled and background work use this computer without asking. Off: that work waits for
                      you to approve each step.
                    </p>
                  </div>
                  <Switch
                    checked={computer.background}
                    disabled={saving}
                    onCheckedChange={(next) => void applyPatch({ background: next })}
                    aria-label="Also when I am not watching"
                  />
                </div>
              </>
            )}
          </>
        )}

        <div className="mt-4">
          <label className="block text-body font-medium text-primary" htmlFor="kiko-computer-workspace">
            Working folder
          </label>
          <WorkingFolder
            key={computer.workspace}
            workspace={computer.workspace}
            saving={saving}
            onSave={async (workspace) => (await applyPatch({ workspace }))?.workspace ?? null}
            onReset={async () => (await applyPatch({ workspace: "" }))?.workspace ?? null}
          />
        </div>

        {settingsError && (
          <p role="alert" className="mt-2 mb-0 flex items-start gap-1.5 text-caption text-primary">
            <AppIcon icon={Alert02Icon} size={13} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
            <span>{settingsError}</span>
          </p>
        )}
      </section>

      <section className="mt-10">
        <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
          Browsers that can use this server
        </h3>
        <div className="mt-4 flex flex-col gap-2">
          {devices.map((device) => {
            const isThisBrowser = fingerprint !== null && device.fingerprint === fingerprint
            return (
              <div
                key={device.id}
                className="flex items-start gap-3 rounded-[var(--yk-radius-card)] bg-control px-3.5 py-3"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2 text-body font-medium text-primary">
                    <span className="truncate">{device.name}</span>
                    {isThisBrowser && (
                      <span className="inline-flex h-5 shrink-0 items-center rounded-[var(--yk-radius-pill)] bg-selected px-2 text-caption font-medium text-primary [box-shadow:var(--yk-edge-top)]">
                        This browser
                      </span>
                    )}
                  </span>
                  <span className="text-caption text-muted">
                    Added {formatDate(device.addedAt)} ·{" "}
                    {device.lastSeenAt === null ? "Never used" : `Last used ${relativeTime(device.lastSeenAt)}`}
                  </span>
                  <code className="font-mono text-caption text-secondary">{device.fingerprint}</code>
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${device.name}`}
                  disabled={removingId === device.id}
                  onClick={() => void handleRemove(device)}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-raised px-2.5 text-caption font-medium text-primary transition-colors duration-base hover:bg-hover disabled:opacity-45"
                >
                  {removingId === device.id ? "Removing…" : "Remove"}
                </button>
              </div>
            )
          })}
        </div>
        {browsersError && (
          <p role="alert" className="mt-2 mb-0 flex items-start gap-1.5 text-caption text-primary">
            <AppIcon icon={Alert02Icon} size={13} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
            <span>{browsersError}</span>
          </p>
        )}
        <p className="mt-3 mb-0 text-footnote text-secondary">
          To add another browser, sign in to Kiko there. It will show a command to run on {info.hostname}.
        </p>
      </section>
    </>
  )
}

function WorkingFolder({
  workspace,
  saving,
  onSave,
  onReset,
}: {
  readonly workspace: string
  readonly saving: boolean
  readonly onSave: (workspace: string) => Promise<string | null>
  readonly onReset: () => Promise<string | null>
}) {
  const [draft, setDraft] = useState(workspace)
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2">
      <input
        id="kiko-computer-workspace"
        type="text"
        value={draft}
        disabled={saving}
        onChange={(e) => setDraft(e.target.value)}
        aria-label="Working folder"
        className="h-8 min-w-[220px] flex-1 rounded-[var(--yk-radius-pill)] border-0 bg-field px-2.5 text-footnote text-primary placeholder:text-muted focus:outline-none disabled:opacity-45"
      />
      <button
        type="button"
        disabled={saving}
        onClick={() => void onSave(draft).then((next) => (next === null ? undefined : setDraft(next)))}
        className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-3.5 text-footnote font-medium text-white [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:opacity-45"
      >
        Save
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={() => void onReset().then((next) => (next === null ? undefined : setDraft(next)))}
        className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-3 text-footnote font-medium text-primary hover:bg-control-hover disabled:opacity-45"
      >
        Reset
      </button>
    </div>
  )
}
