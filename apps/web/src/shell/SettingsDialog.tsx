import { CURRENT_RELEASE, KIKO_API } from "@kiko/protocol"
import { Skeleton } from "~/components/ui/skeleton"
import {
  Alert02Icon,
  Cancel01Icon,
  CloudIcon,
  Copy01Icon,
  CpuIcon,
  Download01Icon,
  FlashIcon,
  Key01Icon,
  MagicWand01Icon,
  Search01Icon,
  Settings02Icon,
  Tick02Icon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons"
import { createElement, useEffect, useMemo, useState, type ComponentType } from "react"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { PackageErrorBoundary } from "~/packages/PackageErrorBoundary"
import {
  useAdditiveSlotEntries,
  useIsBuiltinDisabled,
  usePackageSlotSnapshot,
} from "~/packages/slot-store"
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog"
import { Switch } from "~/components/ui/controls"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { ProviderLogo } from "~/components/ui/provider-logo"
import * as Schema from "effect/Schema"
import { BackendFileError, backendBlob } from "~/lib/backend-config"
import { useKikoAuth } from "~/backend/auth-react"
import {
  deployCloudflareBackend,
  disconnectBackend,
  startCloudflareOAuth,
} from "~/lib/cloudflare-onboarding"
import { clearQueries } from "~/state/query-atoms"
import { applyBubbleStrength, getStoredBubbleStrength, type YukiBubbleStrength } from "~/lib/theme"
import { cn } from "~/lib/utils"
import {
  useProviderDisconnectMutation,
  useProviderOAuthStartMutation,
  useProviderOAuthStatusMutation,
  useProviderOAuthSubmitMutation,
  useProviderSetApiKeyMutation,
  useProvidersQuery,
  useSettingsQuery,
  useSettingsUpdateMutation,
  type ProviderOAuthFlowSnapshot,
} from "~/state/queries"
import { restartOnboarding } from "~/lib/onboarding-flag"
import {
  ProviderOAuthFlowPanel,
  applyFlowSnapshot,
  useBoundedOAuthPolling,
} from "./provider-oauth"
import { useWorkspaceStore, type SettingsSectionId } from "~/state/workspace-store"
import { reconnectNow } from "~/backend/calls"
import { refreshBackend } from "~/backend/actions"
import { getHostInfo } from "~/backend/host-api"
import { linkedUpdateMessage, runLinkedUpdate } from "~/backend/linked-update"
import type { StoredBackend } from "~/backend/BackendConfig"
import { ThisComputerSettings } from "./ThisComputerSettings"
import { reloadPage } from "~/lib/reload"
import { forgetRememberedScreen } from "~/lib/l0"
import { signOutOfServer } from "~/backend/server-session"
import { backendAddress, backendName, isLinkedServer } from "~/backend/backend-display"
import { useTunnelSnapshot } from "~/backend/tunnel/manager"

interface NavItem {
  readonly id: SettingsSectionId
  readonly label: string
  readonly icon: typeof Settings02Icon
  readonly keywords: string
}

const NAV_ITEMS: readonly NavItem[] = [
  {
    id: "general",
    label: "General",
    icon: Settings02Icon,
    keywords: "appearance lighter bubbles density quiet hours morning brief timezone heartbeat memory composer",
  },
  {
    id: "models",
    label: "Models and providers",
    icon: CpuIcon,
    keywords: "providers models api key oauth chatgpt claude openrouter opencode go picker default",
  },
  {
    id: "account",
    label: "Account and backend",
    icon: CloudIcon,
    keywords: "account clerk cloudflare worker backend version update r2 storage disconnect sign out",
  },
  {
    id: "maintenance",
    label: "Maintenance",
    icon: Wrench01Icon,
    keywords: "backup export cache reload diagnostics reset onboarding",
  },
  {
    id: "labs",
    label: "Labs",
    icon: MagicWand01Icon,
    keywords: "experiments beta preview labs",
  },
]

const TIMEZONE_OPTIONS: readonly string[] = (() => {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] })
    .supportedValuesOf?.("timeZone")
  if (supported && supported.length > 0) return supported
  return [
    "UTC",
    "America/Los_Angeles",
    "America/Denver",
    "America/Chicago",
    "America/New_York",
    "Europe/London",
    "Europe/Berlin",
    "Asia/Kolkata",
    "Asia/Singapore",
    "Asia/Tokyo",
    "Australia/Sydney",
  ]
})()

type SettingsSectionSlotComponent = ComponentType<{
  readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
  readonly slot: TockSlotEntryDescriptor["slot"]
  readonly props: Readonly<Record<string, unknown>>
}>

export function SettingsDialog() {
  const open = useWorkspaceStore((s) => s.settingsOpen)
  const section = useWorkspaceStore((s) => s.settingsSection)
  const setSettingsOpen = useWorkspaceStore((s) => s.setSettingsOpen)
  const openSettings = useWorkspaceStore((s) => s.openSettings)
  const packageSectionEntries = useAdditiveSlotEntries("settings.section")
  const { crashed: crashedPackages } = usePackageSlotSnapshot()
  const memoryDisabled = useIsBuiltinDisabled("@tock/memory")
  const subagentsDisabled = useIsBuiltinDisabled("@tock/subagents")
  const [selectedPackageSectionKey, setSelectedPackageSectionKey] = useState<string | null>(null)
  // A warm boot defers Clerk, and the backend (with its latest version) refreshes only once Clerk says who is signed
  // in. This section shows the version and the update button, so ask the control plane now; that loads Clerk if needed.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- revalidates the control plane's backend record (latest version, update available) whenever Account and backend is shown, from every way Settings opens
  useEffect(() => {
    if (open && section === "account") void refreshBackend()
  }, [open, section])

  const {
    enabled: authEnabled,
    isSignedIn,
    userName,
    userEmail,
    backend,
    backendSyncing,
    getToken,
    signOut,
    userId,
  } = useKikoAuth()

  const [navSearch, setNavSearch] = useState("")
  const [bubbleStrength, setBubbleStrength] = useState<YukiBubbleStrength>(() => getStoredBubbleStrength())

  // Models & Providers tab state
  const [modelsTab, setModelsTab] = useState<"providers" | "defaults" | "picker">("providers")
  const [providerSearch, setProviderSearch] = useState("")
  const [modelSearch, setModelSearch] = useState("")
  const [providerFilter, setProviderFilter] = useState<"all" | "connected" | "plans" | "keys">("all")
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState("")
  const [providerFeedback, setProviderFeedback] = useState<{
    readonly kind: "error" | "ok"
    readonly text: string
  } | null>(null)
  const [oauthFlow, setOauthFlow] = useState<ProviderOAuthFlowSnapshot | null>(null)
  const [oauthPromptValue, setOauthPromptValue] = useState("")
  const [disconnectingBackend, setDisconnectingBackend] = useState(false)

  // Account & backend upgrade state
  const [upgrading, setUpgrading] = useState(false)
  const [upgradeError, setUpgradeError] = useState<string | null>(null)
  const [needsCfReconnect, setNeedsCfReconnect] = useState(false)
  const [updateStage, setUpdateStage] = useState<string | null>(null)

  const tunnel = useTunnelSnapshot()
  const tunnelOpen = tunnel.status === "open"
  const linkedBackendOrigin = backend !== null && isLinkedServer(backend) ? backend.backendOrigin : null
  const [linkedSelfUpdate, setLinkedSelfUpdate] = useState<
    { readonly origin: string; readonly selfUpdate: boolean } | null
  >(null)
  const linkedSelfUpdateOfAccount =
    linkedSelfUpdate !== null && linkedSelfUpdate.origin === linkedBackendOrigin ? linkedSelfUpdate.selfUpdate : null
  const linkedUpdateBlocked =
    backend !== null && isLinkedServer(backend) && linkedSelfUpdateOfAccount === false

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- asks a linked server once whether its runner can update itself each time Account and backend opens with the tunnel open
  useEffect(() => {
    if (!open || section !== "account" || linkedBackendOrigin === null || !tunnelOpen) return
    let cancelled = false
    setLinkedSelfUpdate(null)
    void getHostInfo().then(
      (info) => {
        if (!cancelled) setLinkedSelfUpdate({ origin: linkedBackendOrigin, selfUpdate: info.selfUpdate })
      },
      () => {
        // Keep the Update button while the answer is unknown.
      },
    )
    return () => {
      cancelled = true
    }
  }, [open, section, linkedBackendOrigin, tunnelOpen])

  const settingsQuery = useSettingsQuery()
  const updateSettings = useSettingsUpdateMutation()
  const providersQuery = useProvidersQuery(open)
  const setApiKeyMutation = useProviderSetApiKeyMutation()
  const oauthStartMutation = useProviderOAuthStartMutation()
  const oauthSubmitMutation = useProviderOAuthSubmitMutation()
  const oauthStatusMutation = useProviderOAuthStatusMutation()
  const disconnectProviderMutation = useProviderDisconnectMutation()

  // Bounded polling of the active OAuth flow while the dialog is open.
  // Escape / focus-trap / scroll-lock are handled by the shared Base UI Dialog.
  const settingsOAuthFlowId = oauthFlow?.flowId ?? null
  const settingsOAuthAuthUrl = oauthFlow?.authUrl ?? null
  useBoundedOAuthPolling({
    enabled: open,
    flowId: settingsOAuthFlowId,
    initialAuthUrl: settingsOAuthAuthUrl,
    poll: oauthStatusMutation.mutateAsync,
    onSnapshot: (res) => {
      setOauthFlow((cur) => (cur && cur.flowId === res.flowId ? applyFlowSnapshot(res) : cur))
    },
    onCompleted: () => {
      setOauthFlow(null)
      setOauthPromptValue("")
      setProviderFeedback({ kind: "ok", text: "Connected and synced with model picker." })
      void providersQuery.refetch()
    },
    onFailed: (res) => {
      setOauthFlow(null)
      setOauthPromptValue("")
      setProviderFeedback({
        kind: "error",
        text: res.error ?? "OAuth sign-in failed. Try again.",
      })
    },
    onExhausted: (err) => {
      setOauthFlow(null)
      setOauthPromptValue("")
      setProviderFeedback({
        kind: "error",
        text: `${err instanceof Error ? err.message : "Sign-in polling stopped."} Use “Sign in” to retry.`,
      })
    },
  })

  const allProviders = useMemo(() => providersQuery.data ?? [], [providersQuery.data])
  const connectedCount = useMemo(
    () => allProviders.filter((p) => p.configured).length,
    [allProviders],
  )

  const filteredProviders = useMemo(() => {
    const q = providerSearch.trim().toLowerCase()
    return allProviders
      .filter((p) => {
        if (providerFilter === "connected" && !p.configured) return false
        if (providerFilter === "plans" && !p.supportsOAuth) return false
        if (providerFilter === "keys" && !p.supportsApiKey) return false
        if (
          q &&
          !p.name.toLowerCase().includes(q) &&
          !p.id.toLowerCase().includes(q) &&
          !p.models.some((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
        ) {
          return false
        }
        return true
      })
      .sort((a, b) => {
        if (a.configured !== b.configured) return a.configured ? -1 : 1
        return a.name.localeCompare(b.name)
      })
  }, [allProviders, providerSearch, providerFilter])

  const activeProvider = useMemo(() => {
    if (selectedProviderId) {
      const found = allProviders.find((p) => p.id === selectedProviderId)
      if (found) return found
    }
    return filteredProviders[0] ?? allProviders[0] ?? null
  }, [allProviders, filteredProviders, selectedProviderId])

  const filteredActiveModels = useMemo(() => {
    if (!activeProvider) return []
    const q = modelSearch.trim().toLowerCase()
    if (!q) return activeProvider.models
    return activeProvider.models.filter(
      (m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
    )
  }, [activeProvider, modelSearch])

  const connectedModels = useMemo(() => {
    return allProviders
      .filter((p) => p.configured)
      .flatMap((p) =>
        p.models.map((m) => ({
          key: `${p.id}/${m.id}`,
          providerId: p.id,
          providerName: p.name,
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
        })),
      )
  }, [allProviders])

  const activePackageSections = useMemo(() => {
    if (packageSectionEntries.length === 0) return []
    return packageSectionEntries
      .filter((entry) => !crashedPackages.has(entry.packageId) && entry.component && entry.sdk)
      .map((entry) => {
        const label =
          entry.title ??
          (typeof entry.config.title === "string"
            ? entry.config.title
            : typeof entry.config.label === "string"
              ? entry.config.label
              : entry.packageId)
        const keywords =
          typeof entry.config.keywords === "string"
            ? entry.config.keywords.toLowerCase()
            : entry.packageId.toLowerCase()
        return {
          key: `${entry.packageId}@${entry.version}:${entry.exportName}`,
          label,
          keywords,
          entry,
        }
      })
  }, [packageSectionEntries, crashedPackages])

  const filteredNav = NAV_ITEMS.filter((item) => {
    const q = navSearch.trim().toLowerCase()
    if (!q) return true
    return item.label.toLowerCase().includes(q) || item.keywords.includes(q)
  })

  const filteredPackageSections = activePackageSections.filter((item) => {
    const q = navSearch.trim().toLowerCase()
    if (!q) return true
    return item.label.toLowerCase().includes(q) || item.keywords.includes(q)
  })

  const activePackageSection = selectedPackageSectionKey
    ? (activePackageSections.find((item) => item.key === selectedPackageSectionKey) ?? null)
    : null

  const currentNav = NAV_ITEMS.find((n) => n.id === section) ?? NAV_ITEMS[0]!
  const settings = settingsQuery.data ?? {}
  const settingsReady = Boolean(settingsQuery.data) && !settingsQuery.isError
  const settingsBusy = !settingsReady || updateSettings.isPending
  const maxSubagents = settings.maxSubagents ?? 3
  const proactiveHeartbeat = Boolean(settings.proactiveHeartbeat ?? false)
  const displayUser = userName || (authEnabled ? "Account" : "Local workspace")
  const userInitial = displayUser.charAt(0).toUpperCase()

  const handleSelectBubbleStrength = (next: YukiBubbleStrength) => {
    setBubbleStrength(next)
    applyBubbleStrength(next)
  }

  const handleSaveProviderKey = async (providerId: string) => {
    const key = apiKeyInput.trim()
    if (!key) {
      setProviderFeedback({ kind: "error", text: "Enter an API key first." })
      return
    }
    setProviderFeedback(null)
    try {
      const res = await setApiKeyMutation.mutateAsync({ providerId, apiKey: key })
      setApiKeyInput("")
      setProviderFeedback({
        kind: "ok",
        text: `Validated and connected (${res.modelCount} models synced).`,
      })
    } catch (err) {
      setProviderFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleStartProviderOAuth = async (providerId: string) => {
    setProviderFeedback(null)
    try {
      const res = await oauthStartMutation.mutateAsync(providerId)
      if (res.status === "completed") {
        setOauthFlow(null)
        setProviderFeedback({ kind: "ok", text: "Connected." })
        void providersQuery.refetch()
        return
      }
      if (res.status === "failed") {
        setProviderFeedback({ kind: "error", text: res.error ?? "OAuth sign-in failed." })
        return
      }
      setOauthPromptValue("")
      setOauthFlow(applyFlowSnapshot(res, providerId))
      if (res.authUrl) {
        window.open(res.authUrl, "_blank", "noopener,noreferrer")
      }
    } catch (err) {
      setProviderFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleSubmitOAuthCode = async (submittedValue?: string) => {
    const value = (submittedValue ?? oauthPromptValue).trim()
    if (!oauthFlow || !value || oauthSubmitMutation.isPending) return
    setProviderFeedback(null)
    try {
      const res = await oauthSubmitMutation.mutateAsync({
        flowId: oauthFlow.flowId,
        value,
      })
      if (res.status === "completed") {
        setOauthFlow(null)
        setOauthPromptValue("")
        setProviderFeedback({ kind: "ok", text: "Connected and synced." })
        void providersQuery.refetch()
      } else if (res.status === "failed") {
        setProviderFeedback({ kind: "error", text: res.error ?? "Code rejected." })
        setOauthFlow(null)
        setOauthPromptValue("")
      } else {
        // awaiting_auth / awaiting_input transition: store the full snapshot
        // (authUrl / deviceCode / prompt may all have changed).
        setOauthFlow(applyFlowSnapshot(res, oauthFlow.providerId))
        setOauthPromptValue("")
      }
    } catch (err) {
      setProviderFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleCancelOAuth = () => {
    setOauthFlow(null)
    setOauthPromptValue("")
  }

  const handleDisconnectProvider = async (providerId: string) => {
    if (!window.confirm("Disconnect this provider? You can reconnect it any time.")) return
    setProviderFeedback(null)
    try {
      await disconnectProviderMutation.mutateAsync(providerId)
      if (oauthFlow?.providerId === providerId) handleCancelOAuth()
      setProviderFeedback({ kind: "ok", text: "Disconnected." })
    } catch (err) {
      setProviderFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      })
      toast.error(err instanceof Error ? err.message : "Could not disconnect provider.")
    }
  }

  const handleDisconnectBackend = async () => {
    if (!window.confirm("Disconnect your backend? Yuki will need to be set up again.")) return
    setDisconnectingBackend(true)
    try {
      const token = await getToken()
      if (!token) throw new Error("Sign in to disconnect your backend.")
      await disconnectBackend(token)
      clearQueries()
      setSettingsOpen(false)
      toast.info("Backend disconnected.")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not disconnect backend.")
    } finally {
      setDisconnectingBackend(false)
    }
  }

  /** Ends this browser's session on a self-hosted server, and drops what it remembered from it, cached screens included. */
  const handleSignOutOfServer = async () => {
    clearQueries()
    forgetRememberedScreen()
    setSettingsOpen(false)
    await signOutOfServer()
    reloadPage("signed-out")
  }

  const handleSignOut = async () => {
    clearQueries()
    setSettingsOpen(false)
    await signOut()
  }

  /** A linked server updates itself through its runner; one started any other way updates the way it was installed. */
  const handleLinkedUpgrade = async (linked: StoredBackend) => {
    const result = await runLinkedUpdate({ latestVersion: linked.latestVersion, onStage: setUpdateStage })
    if (result.kind !== "updated") {
      setUpgradeError(linkedUpdateMessage(result))
      return
    }
    await refreshBackend()
    reconnectNow()
    toast.success(`Updated to ${result.version}`)
  }

  const handleUpgradeBackend = async () => {
    setUpgradeError(null)
    setNeedsCfReconnect(false)
    setUpgrading(true)
    const linked = backend !== null && isLinkedServer(backend)
    try {
      if (linked) {
        await handleLinkedUpgrade(backend)
        return
      }
      const token = await getToken()
      if (!token) throw new Error("Sign in to update your backend.")
      await deployCloudflareBackend(token, {
        ...(backend?.cfAccountId ? { accountId: backend.cfAccountId } : {}),
        ...(backend?.workerName ? { workerName: backend.workerName } : {}),
      } as Parameters<typeof deployCloudflareBackend>[1])
      toast.info("Backend updated.")
      reconnectNow()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!linked && msg.includes("cf_reconnect_required")) {
        setNeedsCfReconnect(true)
        setUpgradeError("Cloudflare sign-in expired. Reconnect to push the update.")
      } else {
        setUpgradeError(msg)
      }
    } finally {
      setUpgrading(false)
      setUpdateStage(null)
    }
  }

  const handleExportBackup = async () => {
    try {
      const blob = await backendBlob(KIKO_API.backupExport()).catch((cause: unknown) => {
        throw Schema.is(BackendFileError)(cause) && cause.status !== undefined ? new Error(`Backup export failed (${cause.status})`) : cause
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `kiko-backup-${new Date().toISOString().slice(0, 10)}.zip`
      a.click()
      URL.revokeObjectURL(url)
      toast.info("Backup downloaded.")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not download backup.")
    }
  }

  const handleClearBrowserCache = async () => {
    if (!window.confirm("Clear cached browser assets and reload? Your backend data is untouched.")) {
      return
    }
    try {
      if ("serviceWorker" in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations()
        await Promise.all(regs.map((r) => r.unregister()))
      }
      if ("caches" in window) {
        const keys = await caches.keys()
        await Promise.all(keys.map((k) => caches.delete(k)))
      }
      reloadPage("browser-cache-cleared")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not clear browser cache.")
    }
  }

  const handleRestartOnboarding = () => {
    if (!window.confirm("Restart onboarding? Your existing backend and data will stay intact.")) {
      return
    }
    restartOnboarding(userId)
    reloadPage("onboarding-restarted")
  }

  const handleCopyDiagnostics = async () => {
    const payload = {
      appVersion: CURRENT_RELEASE.version,
      backendVersion: backend?.deployedVersion ?? "local",
      backendOrigin: backend?.backendOrigin ?? window.location.origin,
      r2Enabled: Boolean(backend?.r2Enabled),
      connectedProviders: allProviders.filter((p) => p.configured).map((p) => p.id),
      activeModel: settings.model ?? null,
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2))
      toast.info("Diagnostics copied.")
    } catch {
      toast.error("Clipboard unavailable.")
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => setSettingsOpen(next)}>
      <DialogPopup
        showCloseButton={false}
        backdropClassName="z-[60]"
        viewportClassName="z-[60] max-md:p-0"
        className="h-[min(780px,88dvh)] w-[min(1120px,94vw)] max-w-[min(1120px,94vw)] overflow-hidden rounded-[var(--yk-radius-panel)] bg-raised shadow-modal max-md:h-[min(780px,88dvh)] max-md:w-full max-md:max-w-none max-md:rounded-[var(--yk-radius-panel)]"
        aria-label="Settings"
      >
        <DialogTitle className="sr-only">Settings</DialogTitle>
        <div data-settings-dialog="" className="flex min-h-0 flex-1 flex-row max-md:flex-col">
        {/* Left Navigation Rail — horizontal scrollable top strip on mobile/tablet */}
        <aside className="flex w-[252px] shrink-0 flex-col bg-page px-2.5 py-3 max-md:w-full max-md:shrink-0 max-md:flex-row max-md:items-center max-md:gap-2 max-md:overflow-x-auto max-md:px-3 max-md:py-2">
          <label className="mb-2.5 flex h-8 items-center gap-2 rounded-[var(--yk-radius-pill)] bg-control px-2.5 text-muted max-md:mb-0 max-md:w-36 max-md:shrink-0">
            <AppIcon icon={Search01Icon} size={14} strokeWidth={1.5} />
            <input
              type="text"
              value={navSearch}
              onChange={(e) => setNavSearch(e.target.value)}
              placeholder="Search settings"
              aria-label="Search settings"
              className="min-w-0 flex-1 border-0 bg-transparent text-footnote text-primary placeholder:text-muted focus:outline-none"
            />
          </label>

          <nav className="flex flex-col gap-0.5 max-md:flex-row max-md:overflow-x-auto">
            {filteredNav.map((item) => {
              const active = !activePackageSection && item.id === section
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSelectedPackageSectionKey(null)
                    openSettings(item.id)
                  }}
                  className={cn(
                    "flex h-8 w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-[var(--yk-radius-card)] border-0 px-2.5 text-left text-body transition-colors duration-base max-md:w-auto max-md:whitespace-nowrap",
                    active
                      ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)]"
                      : "bg-transparent text-primary hover:bg-hover",
                  )}
                >
                  <AppIcon
                    icon={item.icon}
                    size={16}
                    strokeWidth={1.5}
                    className="shrink-0 text-secondary"
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              )
            })}
            {filteredPackageSections.map((item) => {
              const active = activePackageSection?.key === item.key
              return (
                <button
                  key={item.key}
                  type="button"
                  data-settings-package-section={item.entry.packageId}
                  onClick={() => setSelectedPackageSectionKey(item.key)}
                  className={cn(
                    "flex h-8 w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-[var(--yk-radius-card)] border-0 px-2.5 text-left text-body transition-colors duration-base max-md:w-auto max-md:whitespace-nowrap",
                    active
                      ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)]"
                      : "bg-transparent text-primary hover:bg-hover",
                  )}
                >
                  <AppIcon
                    icon={Settings02Icon}
                    size={16}
                    strokeWidth={1.5}
                    className="shrink-0 text-secondary"
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              )
            })}
            {filteredNav.length === 0 && filteredPackageSections.length === 0 && (
              <p className="mx-2.5 my-2 text-footnote text-muted">No settings match.</p>
            )}
          </nav>

          <div className="mt-auto flex items-center gap-2.5 px-2.5 py-2 max-md:mt-0 max-md:hidden">
            <span className="grid size-[26px] shrink-0 place-items-center rounded-full bg-[var(--yk-a-500)] text-caption font-medium text-white">
              {userInitial}
            </span>
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-footnote font-medium text-primary">{displayUser}</span>
              <span className="text-caption text-muted">Yuki {CURRENT_RELEASE.version}</span>
            </div>
          </div>
        </aside>

        {/* Right Main Content */}
        <div className="flex min-w-0 flex-1 flex-col max-md:min-h-0">
          <header className="flex h-14 shrink-0 items-center gap-2.5 pr-3.5 pl-10 max-md:pl-4">
            <span className="flex-1 text-body text-secondary">
              Settings
              <span className="mx-2 text-muted">/</span>
              <span className="font-medium text-primary">
                {activePackageSection ? activePackageSection.label : currentNav.label}
              </span>
            </span>
            <button
              type="button"
              onClick={() => setSettingsOpen(false)}
              aria-label="Close settings"
              className="grid size-7 cursor-pointer place-items-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-secondary transition-colors duration-base hover:bg-hover hover:text-primary"
            >
              <AppIcon icon={Cancel01Icon} size={16} strokeWidth={1.5} />
            </button>
          </header>

          {settingsQuery.isLoading && (
            <div aria-hidden="true" className="mx-4 mt-2 flex shrink-0 flex-col gap-2 md:mx-10">
              <div className="h-4 w-40 animate-pulse rounded bg-control" />
              <div className="h-16 w-full animate-pulse rounded-[var(--yk-radius-card)] bg-control" />
            </div>
          )}
          {settingsQuery.isError && (
            <div className="mx-4 mt-2 flex shrink-0 items-center justify-between gap-3 rounded-[var(--yk-radius-card)] bg-field px-3.5 py-2.5 text-footnote text-primary md:mx-10">
              <span>Couldn’t load settings. Showing defaults may be out of date.</span>
              <button
                type="button"
                onClick={() => void settingsQuery.refetch()}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover"
              >
                Retry
              </button>
            </div>
          )}

          {/* PACKAGE SETTINGS SECTION */}
          {activePackageSection && activePackageSection.entry.component && activePackageSection.entry.sdk && (
            <div className="min-h-0 flex-1 overflow-y-auto" data-settings-package-content={activePackageSection.entry.packageId}>
              <div className="max-w-[680px] px-4 pt-3 md:px-10 pb-16">
                <PackageErrorBoundary
                  packageId={activePackageSection.entry.packageId}
                  slot="settings.section"
                  resetKey={activePackageSection.key}
                  fallback={
                    <p className="mt-4 text-footnote text-muted">
                      This package settings section could not be displayed.
                    </p>
                  }
                >
                  {createElement(activePackageSection.entry.component as SettingsSectionSlotComponent, {
                    sdk: activePackageSection.entry.sdk,
                    slot: "settings.section",
                    props: { sectionKey: activePackageSection.key, close: () => setSettingsOpen(false) },
                  })}
                </PackageErrorBoundary>
              </div>
            </div>
          )}

          {/* GENERAL */}
          {!activePackageSection && section === "general" && (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="max-w-[680px] px-4 pt-3 md:px-10 pb-16">
                <section className="mt-4">
                  <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
                    Appearance
                  </h3>
                  <div className="flex items-center gap-8 py-3.5">
                    <div className="min-w-0 flex-1">
                      <span className="block text-body font-medium text-primary">Bubble tint</span>
                      <p className="mt-0.5 mb-0 text-footnote text-secondary">
                        How strongly channel colors tint message bubbles on Lighter.
                      </p>
                    </div>
                  </div>
                  <div className="mt-1 mb-2 inline-flex rounded-[var(--yk-radius-panel)] bg-sunken p-1">
                    {(
                      [
                        { id: "soft", label: "Soft" },
                        { id: "medium", label: "Medium" },
                        { id: "deep", label: "Deep" },
                      ] as const
                    ).map((opt) => {
                      const on = bubbleStrength === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => handleSelectBubbleStrength(opt.id)}
                          className={cn(
                            "cursor-pointer rounded-[var(--yk-radius-modal)] border-0 px-3 py-1.5 text-footnote font-medium transition-colors duration-base",
                            on
                              ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)]"
                              : "bg-transparent text-secondary hover:bg-hover hover:text-primary",
                          )}
                        >
                          {opt.label}
                        </button>
                      )
                    })}
                  </div>
                </section>

                <section className="mt-10">
                  <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
                    Yuki’s day
                  </h3>
                  <p className="mt-0 mb-4 max-w-[560px] text-footnote text-secondary">
                    When she stays quiet, when she briefs you, and how she reads the clock. Routines
                    follow the same time zone.
                  </p>

                  <div className="mb-3 flex flex-wrap gap-2">
                    <label className="inline-flex h-8 items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-2.5 text-footnote">
                      <span className="text-muted">Quiet from</span>
                      <input
                        type="time"
                        disabled={settingsBusy}
                        value={settings.quietHoursStart ?? ""}
                        onChange={(e) =>
                          updateSettings.mutate({ quietHoursStart: e.target.value || null })
                        }
                        className="border-0 bg-transparent text-footnote text-primary focus:outline-none disabled:opacity-45"
                      />
                      {settings.quietHoursStart && (
                        <button
                          type="button"
                          disabled={settingsBusy}
                          onClick={() => updateSettings.mutate({ quietHoursStart: null })}
                          aria-label="Clear quiet start time"
                          className="grid size-4 cursor-pointer place-items-center rounded text-muted hover:text-primary"
                        >
                          <AppIcon icon={Cancel01Icon} size={11} strokeWidth={1.75} />
                        </button>
                      )}
                    </label>
                    <label className="inline-flex h-8 items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-2.5 text-footnote">
                      <span className="text-muted">until</span>
                      <input
                        type="time"
                        disabled={settingsBusy}
                        value={settings.quietHoursEnd ?? ""}
                        onChange={(e) =>
                          updateSettings.mutate({ quietHoursEnd: e.target.value || null })
                        }
                        className="border-0 bg-transparent text-footnote text-primary focus:outline-none disabled:opacity-45"
                      />
                      {settings.quietHoursEnd && (
                        <button
                          type="button"
                          disabled={settingsBusy}
                          onClick={() => updateSettings.mutate({ quietHoursEnd: null })}
                          aria-label="Clear quiet end time"
                          className="grid size-4 cursor-pointer place-items-center rounded text-muted hover:text-primary"
                        >
                          <AppIcon icon={Cancel01Icon} size={11} strokeWidth={1.75} />
                        </button>
                      )}
                    </label>
                    <label className="inline-flex h-8 items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-2.5 text-footnote">
                      <span className="text-muted">Morning brief</span>
                      <input
                        type="time"
                        disabled={settingsBusy}
                        value={settings.morningBriefTime ?? ""}
                        onChange={(e) =>
                          updateSettings.mutate({ morningBriefTime: e.target.value || null })
                        }
                        className="border-0 bg-transparent text-footnote text-primary focus:outline-none disabled:opacity-45"
                      />
                      {settings.morningBriefTime && (
                        <button
                          type="button"
                          disabled={settingsBusy}
                          onClick={() => updateSettings.mutate({ morningBriefTime: null })}
                          aria-label="Clear morning brief time"
                          className="grid size-4 cursor-pointer place-items-center rounded text-muted hover:text-primary"
                        >
                          <AppIcon icon={Cancel01Icon} size={11} strokeWidth={1.75} />
                        </button>
                      )}
                    </label>
                    <label className="inline-flex h-8 items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-2.5 text-footnote text-primary">
                      <span className="text-muted">Time zone</span>
                      <select
                        disabled={settingsBusy}
                        value={settings.timezone ?? "UTC"}
                        onChange={(e) => updateSettings.mutate({ timezone: e.target.value })}
                        aria-label="Time zone"
                        className="max-w-[180px] cursor-pointer border-0 bg-transparent text-footnote text-primary focus:outline-none disabled:opacity-45"
                      >
                        {settings.timezone && !TIMEZONE_OPTIONS.includes(settings.timezone) && (
                          <option value={settings.timezone}>{settings.timezone}</option>
                        )}
                        {TIMEZONE_OPTIONS.map((tz) => (
                          <option key={tz} value={tz}>
                            {tz}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {settings.morningBriefTime && !proactiveHeartbeat && (
                    <p className="mt-0 mb-3 text-caption text-muted">
                      Morning brief is paused while proactive check-ins are off.
                    </p>
                  )}

                  <div className="flex items-center gap-8 py-3.5">
                    <div className="min-w-0 flex-1">
                      <span className="block text-body font-medium text-primary">
                        Check in on her own
                      </span>
                      <p className="mt-0.5 mb-0 text-footnote text-secondary">
                        Every 3 hours Yuki looks at your accounts and only speaks up if something
                        needs you. Never during quiet hours.
                      </p>
                    </div>
                    <Switch
                      checked={proactiveHeartbeat}
                      disabled={settingsBusy}
                      onCheckedChange={(next) => updateSettings.mutate({ proactiveHeartbeat: next })}
                      aria-label="Check in on her own"
                    />
                  </div>

                  {!subagentsDisabled && (
                    <div className="flex items-center gap-8 py-3.5">
                      <div className="min-w-0 flex-1">
                        <span className="block text-body font-medium text-primary">
                          Helpers at once
                        </span>
                        <p className="mt-0.5 mb-0 text-footnote text-secondary">
                          How many subagents Yuki can run in parallel for research and routines.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                          <button
                            key={n}
                            type="button"
                            disabled={settingsBusy}
                            aria-pressed={n === maxSubagents}
                            aria-label={`${n} helpers`}
                            onClick={() => updateSettings.mutate({ maxSubagents: n })}
                            className={cn(
                              "grid size-7 cursor-pointer place-items-center rounded-[var(--yk-radius-pill)] border-0 p-0 text-caption font-medium tabular-nums transition-colors duration-fast disabled:opacity-45",
                              n === maxSubagents
                                ? "text-white [background:var(--yk-btn-primary)]"
                                : "bg-control text-secondary hover:bg-control-hover hover:text-primary",
                            )}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </section>

                {!memoryDisabled && (
                  <section className="mt-10">
                    <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
                      Memory
                    </h3>
                    <div className="flex items-center gap-8 py-3.5">
                      <div className="min-w-0 flex-1">
                        <span className="block text-body font-medium text-primary">Pause memory</span>
                        <p className="mt-0.5 mb-0 text-footnote text-secondary">
                          Yuki stops learning new things. What she knows stays until you forget it.
                        </p>
                      </div>
                      <Switch
                        checked={Boolean(settings.memoryPaused)}
                        disabled={settingsBusy}
                        onCheckedChange={(next) => updateSettings.mutate({ memoryPaused: next })}
                        aria-label="Pause memory"
                      />
                    </div>
                  </section>
                )}
              </div>
            </div>
          )}

          {/* MODELS AND PROVIDERS — Tabs + List & Detail synced directly to pi-ai */}
          {!activePackageSection && section === "models" && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 gap-1 px-4 pt-1 md:px-10 pb-2.5">
                <button
                  type="button"
                  onClick={() => setModelsTab("providers")}
                  className={cn(
                    "inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-card)] border-0 px-3 text-footnote transition-colors duration-base",
                    modelsTab === "providers"
                      ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)]"
                      : "bg-transparent text-secondary hover:bg-hover",
                  )}
                >
                  Providers
                  <span className="text-caption text-muted">{connectedCount} connected</span>
                </button>
                <button
                  type="button"
                  onClick={() => setModelsTab("defaults")}
                  className={cn(
                    "inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-card)] border-0 px-3 text-footnote transition-colors duration-base",
                    modelsTab === "defaults"
                      ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)]"
                      : "bg-transparent text-secondary hover:bg-hover",
                  )}
                >
                  Defaults
                </button>
                <button
                  type="button"
                  onClick={() => setModelsTab("picker")}
                  className={cn(
                    "inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-card)] border-0 px-3 text-footnote transition-colors duration-base",
                    modelsTab === "picker"
                      ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)]"
                      : "bg-transparent text-secondary hover:bg-hover",
                  )}
                >
                  Model picker
                  <span className="text-caption text-muted">{connectedModels.length} synced</span>
                </button>
              </div>

              {modelsTab === "providers" && (
                <div className="flex min-h-0 flex-1 max-md:flex-col max-md:overflow-y-auto">
                  {/* Left provider list */}
                  <div className="flex w-[328px] shrink-0 flex-col gap-2.5 pt-1 pr-5 pl-4 md:pl-10 max-md:w-full max-md:shrink-0 max-md:pr-4">
                    <label className="flex h-[34px] shrink-0 items-center gap-2 rounded-[var(--yk-radius-pill)] bg-field px-2.5 text-muted">
                      <AppIcon icon={Search01Icon} size={14} strokeWidth={1.5} />
                      <input
                        type="text"
                        value={providerSearch}
                        onChange={(e) => setProviderSearch(e.target.value)}
                        placeholder={`Search ${allProviders.length} providers`}
                        aria-label="Search providers"
                        className="min-w-0 flex-1 border-0 bg-transparent text-footnote text-primary placeholder:text-muted focus:outline-none"
                      />
                      {providerSearch && (
                        <button
                          type="button"
                          aria-label="Clear search"
                          onClick={() => setProviderSearch("")}
                          className="grid size-5 cursor-pointer place-items-center rounded-[var(--yk-radius-control)] border-0 bg-transparent text-muted hover:bg-control-hover hover:text-primary"
                        >
                          <AppIcon icon={Cancel01Icon} size={12} strokeWidth={1.5} />
                        </button>
                      )}
                    </label>

                    <div className="inline-flex shrink-0 gap-0.5 self-start rounded-[var(--yk-radius-card)] bg-control p-0.5">
                      {(
                        [
                          { id: "all", label: "All" },
                          { id: "connected", label: "Connected" },
                          { id: "plans", label: "Plans" },
                          { id: "keys", label: "Keys" },
                        ] as const
                      ).map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setProviderFilter(f.id)}
                          className={cn(
                            "inline-flex h-[22px] cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 px-2 text-caption transition-colors duration-fast",
                            providerFilter === f.id
                              ? "bg-selected-hover text-primary [box-shadow:var(--yk-edge-top)]"
                              : "bg-transparent text-secondary hover:text-primary",
                          )}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>

                    <div className="-mx-2.5 min-h-0 flex-1 overflow-y-auto pr-2 pb-6 max-md:max-h-56 max-md:flex-none max-md:overflow-y-auto">
                      {providersQuery.isLoading ? (
                        <div aria-hidden="true" className="mx-2.5 my-4 flex flex-col gap-2">
                          {[0, 1, 2, 3].map((i) => (
                            <div key={i} className="h-[42px] w-full animate-pulse rounded-[var(--yk-radius-card)] bg-control" />
                          ))}
                        </div>
                      ) : providersQuery.isError ? (
                        <div className="mx-2.5 my-4 flex flex-col items-start gap-2">
                          <p className="m-0 text-footnote text-primary">Couldn’t load providers.</p>
                          <button
                            type="button"
                            onClick={() => void providersQuery.refetch()}
                            className="inline-flex h-7 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover"
                          >
                            Retry
                          </button>
                        </div>
                      ) : filteredProviders.length === 0 ? (
                        <p className="mx-2.5 my-4 text-footnote text-muted">
                          No providers match this filter.
                        </p>
                      ) : (
                        filteredProviders.map((prov) => {
                          const selected = activeProvider?.id === prov.id
                          return (
                            <button
                              key={prov.id}
                              type="button"
                              onClick={() => {
                                setSelectedProviderId(prov.id)
                                setModelSearch("")
                                setApiKeyInput("")
                                setProviderFeedback(null)
                                setOauthFlow(null)
                                setOauthPromptValue("")
                              }}
                              className={cn(
                                "flex h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--yk-radius-card)] border-0 px-2.5 text-left transition-colors duration-base",
                                selected
                                  ? "bg-selected [box-shadow:var(--yk-edge-top)]"
                                  : "bg-transparent hover:bg-hover",
                              )}
                            >
                              <ProviderLogo providerId={prov.id} label={prov.name} size={18} />
                              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="truncate text-footnote font-medium leading-tight text-primary">
                                  {prov.name}
                                </span>
                                <span className="truncate text-caption leading-tight text-muted">
                                  {prov.configured
                                    ? `${prov.authType === "oauth" ? "Plan" : prov.authType === "api_key" ? "API key" : "Connected"} · ${prov.modelCount}`
                                    : prov.supportsOAuth && prov.supportsApiKey
                                      ? "Plan or API key"
                                      : prov.supportsOAuth
                                        ? "Plan sign-in"
                                        : "API key"}
                                </span>
                              </span>
                              {prov.configured && (
                                <span className="size-[7px] shrink-0 rounded-full bg-[var(--yk-green)]" />
                              )}
                            </button>
                          )
                        })
                      )}
                    </div>
                  </div>

                  {/* Right provider detail */}
                  <div className="min-w-0 flex-1 overflow-y-auto px-4 pt-1.5 pb-12 md:px-7 max-md:flex-none max-md:overflow-visible">
                    {activeProvider ? (
                      <div className="flex max-w-[540px] flex-col gap-6">
                        <div className="flex items-start gap-3.5">
                          <ProviderLogo
                            providerId={activeProvider.id}
                            label={activeProvider.name}
                            size={32}
                            className="rounded-[var(--yk-radius-card)]"
                          />
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="font-title text-heading font-normal text-primary">
                              {activeProvider.name}
                            </span>
                            <span className="text-footnote text-secondary">
                              {activeProvider.configured
                                ? `Connected via ${activeProvider.authType === "oauth" ? "OAuth plan" : "API key"} — ${activeProvider.modelCount} live models`
                                : `${activeProvider.modelCount} models available from pi-ai`}
                            </span>
                          </div>
                          {activeProvider.configured && (
                            <button
                              type="button"
                              disabled={disconnectProviderMutation.isPending}
                              onClick={() => void handleDisconnectProvider(activeProvider.id)}
                              className="inline-flex h-7 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover disabled:opacity-45"
                            >
                              Disconnect
                            </button>
                          )}
                        </div>

                        {providerFeedback && (
                          <div className="flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2.5 text-footnote text-primary">
                            <AppIcon
                              icon={providerFeedback.kind === "ok" ? Tick02Icon : Alert02Icon}
                              size={15}
                              strokeWidth={1.5}
                              className={cn(
                                "mt-0.5 shrink-0",
                                providerFeedback.kind === "ok"
                                  ? "text-[var(--yk-green)]"
                                  : "text-[var(--yk-amber)]",
                              )}
                            />
                            <span>{providerFeedback.text}</span>
                          </div>
                        )}

                        {activeProvider.supportsOAuth && (
                          <div className="flex flex-col gap-2">
                            <span className="text-body font-medium text-primary">
                              Sign in with your plan
                            </span>
                            <p className="m-0 text-caption text-secondary">
                              Uses live pi-ai OAuth. Tokens refresh automatically in your Vault.
                            </p>
                            <div className="mt-0.5 flex items-center gap-2">
                              <button
                                type="button"
                                disabled={oauthStartMutation.isPending || oauthSubmitMutation.isPending}
                                onClick={() => void handleStartProviderOAuth(activeProvider.id)}
                                className="inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--yk-radius-pill)] border-0 px-3.5 text-footnote font-medium text-white [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:opacity-45"
                              >
                                <AppIcon icon={FlashIcon} size={14} strokeWidth={1.5} />
                                {activeProvider.configured && activeProvider.authType === "oauth"
                                  ? "Reconnect plan"
                                  : `Sign in to ${activeProvider.name}`}
                              </button>
                            </div>

                            {oauthFlow && oauthFlow.providerId === activeProvider.id && (
                              <ProviderOAuthFlowPanel
                                flow={oauthFlow}
                                value={oauthPromptValue}
                                onValueChange={setOauthPromptValue}
                                onSubmit={(submitted) => handleSubmitOAuthCode(submitted)}
                                onCancel={handleCancelOAuth}
                                pending={oauthStartMutation.isPending || oauthSubmitMutation.isPending}
                              />
                            )}
                          </div>
                        )}

                        {activeProvider.supportsApiKey && (
                          <div className="flex flex-col gap-2">
                            <span className="text-body font-medium text-primary">API key</span>
                            <p className="m-0 text-caption text-secondary">
                              Validated live against {activeProvider.name} before saving to your
                              encrypted Vault. Invalid keys are rejected immediately.
                            </p>
                            <div className="mt-0.5 flex items-center gap-2">
                              <input
                                type="password"
                                value={apiKeyInput}
                                onChange={(e) => setApiKeyInput(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    void handleSaveProviderKey(activeProvider.id)
                                  }
                                }}
                                placeholder={`Paste ${activeProvider.name} API key`}
                                className="h-9 flex-1 rounded-[var(--yk-radius-pill)] border-0 bg-field px-3 font-mono text-caption text-primary placeholder:text-muted focus:outline-none"
                              />
                              <button
                                type="button"
                                disabled={setApiKeyMutation.isPending}
                                onClick={() => void handleSaveProviderKey(activeProvider.id)}
                                className="inline-flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--yk-radius-pill)] border-0 px-3.5 text-footnote font-medium text-white [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:opacity-45"
                              >
                                <AppIcon icon={Key01Icon} size={14} strokeWidth={1.5} />
                                {setApiKeyMutation.isPending ? "Validating…" : "Save key"}
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="flex flex-col gap-2">
                          <div className="flex items-center justify-between gap-3">
                            <span className="text-body font-medium text-primary">
                              Available models ({activeProvider.models.length})
                            </span>
                            {activeProvider.models.length > 12 && (
                              <label className="flex h-7 w-44 items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-2 text-muted">
                                <AppIcon icon={Search01Icon} size={12} strokeWidth={1.5} />
                                <input
                                  type="text"
                                  value={modelSearch}
                                  onChange={(e) => setModelSearch(e.target.value)}
                                  placeholder="Filter models"
                                  aria-label="Filter models"
                                  className="min-w-0 flex-1 border-0 bg-transparent text-caption text-primary placeholder:text-muted focus:outline-none"
                                />
                              </label>
                            )}
                          </div>
                          <div className="-mx-2.5 flex flex-col gap-0.5">
                            {filteredActiveModels.length === 0 ? (
                              <p className="mx-2.5 my-2 text-caption text-muted">
                                No models match “{modelSearch}”.
                              </p>
                            ) : (
                              filteredActiveModels.slice(0, 60).map((m) => (
                                <div
                                  key={m.id}
                                  className="flex h-9 items-center justify-between gap-3 rounded-[var(--yk-radius-card)] px-2.5 transition-colors duration-fast hover:bg-hover"
                                >
                                  <span className="flex min-w-0 flex-1 items-center gap-2">
                                    <span className="truncate text-footnote text-primary">
                                      {m.name}
                                    </span>
                                    {m.reasoning && (
                                      <span className="shrink-0 rounded-[var(--yk-radius-control)] bg-control px-1.5 py-0.5 text-caption leading-none text-muted">
                                        Reasoning
                                      </span>
                                    )}
                                  </span>
                                  <span className="max-w-[46%] shrink-0 truncate text-right font-mono text-caption text-muted">
                                    {m.id}
                                  </span>
                                </div>
                              ))
                            )}
                            {filteredActiveModels.length > 60 && (
                              <p className="mx-2.5 my-1 text-caption text-muted">
                                Showing 60 of {filteredActiveModels.length} — use filter above to
                                narrow down.
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <p className="text-footnote text-muted">Select a provider to configure.</p>
                    )}
                  </div>
                </div>
              )}

              {modelsTab === "defaults" && (
                <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 md:px-10 pb-12">
                  <div className="flex max-w-[560px] flex-col gap-6">
                    <div className="flex flex-col gap-2">
                      <span className="text-caption text-muted">Default chat model</span>
                      <select
                        disabled={settingsBusy || providersQuery.isLoading}
                        value={settings.model ?? ""}
                        onChange={(e) =>
                          updateSettings.mutate({ model: e.target.value || null })
                        }
                        className="h-11 rounded-[var(--yk-radius-pill)] border-0 bg-field px-3.5 text-body text-primary focus:outline-none disabled:opacity-45"
                      >
                        <option value="">Auto (best available)</option>
                        {settings.model &&
                          !connectedModels.some((m) => m.key === settings.model) && (
                            <option value={settings.model} disabled>
                              {settings.model} (unavailable)
                            </option>
                          )}
                        {connectedModels.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.providerName} — {m.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-col gap-2">
                      <span className="text-caption text-muted">
                        Background &amp; routine model
                      </span>
                      <select
                        disabled={settingsBusy || providersQuery.isLoading}
                        value={settings.backgroundModel ?? ""}
                        onChange={(e) =>
                          updateSettings.mutate({ backgroundModel: e.target.value || null })
                        }
                        className="h-11 rounded-[var(--yk-radius-pill)] border-0 bg-field px-3.5 text-body text-primary focus:outline-none disabled:opacity-45"
                      >
                        <option value="">Same as chat model</option>
                        {settings.backgroundModel &&
                          !connectedModels.some((m) => m.key === settings.backgroundModel) && (
                            <option value={settings.backgroundModel} disabled>
                              {settings.backgroundModel} (unavailable)
                            </option>
                          )}
                        {connectedModels.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.providerName} — {m.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              )}

              {modelsTab === "picker" && (
                <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 md:px-10 pb-12">
                  <div className="flex max-w-[560px] flex-col gap-2">
                    <p className="mt-0 mb-2 text-footnote text-secondary">
                      The composer model picker stays in direct sync with your connected pi-ai
                      providers.
                    </p>
                    {connectedModels.length === 0 ? (
                      <p className="text-footnote text-muted">
                        Connect a provider in the Providers tab to populate the model picker.
                      </p>
                    ) : (
                      connectedModels.map((m) => (
                        <div
                          key={m.key}
                          className="flex h-10 items-center justify-between gap-3 rounded-[var(--yk-radius-card)] px-2.5 hover:bg-hover"
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2.5">
                            <ProviderLogo providerId={m.providerId} label={m.providerName} size={16} />
                            <span className="truncate text-body text-primary">{m.name}</span>
                          </span>
                          <span className="shrink-0 text-caption text-muted">{m.providerName}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ACCOUNT AND BACKEND */}
          {!activePackageSection && section === "account" && (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="max-w-[680px] px-4 pt-3 md:px-10 pb-16">
                <section className="mt-4">
                  <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">You</h3>
                  <div className="my-3.5 flex items-center gap-3.5">
                    <span className="grid size-10 shrink-0 place-items-center rounded-full bg-[var(--yk-a-500)] text-body font-medium text-white">
                      {userInitial}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="text-body font-medium text-primary">{displayUser}</span>
                      <span className="text-footnote text-secondary">
                        {userEmail || (authEnabled ? "Not signed in" : "Single-tenant mode")}
                      </span>
                    </div>
                    {authEnabled && isSignedIn && (
                      <button
                        type="button"
                        onClick={() => void handleSignOut()}
                        className="inline-flex h-8 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-3 text-footnote font-medium text-primary hover:bg-control-hover"
                      >
                        Sign out
                      </button>
                    )}
                  </div>
                </section>

                <section className="mt-10">
                  <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
                    Your backend
                  </h3>
                  <p className="mt-0 mb-4 text-footnote text-secondary">
                    {!authEnabled
                      ? "Yuki runs on this Kiko server, which keeps all of its data on its own disk."
                      : backend?.kind === "self_hosted"
                        ? "Yuki runs on a Kiko server you host yourself, reached through app.kiko.works."
                        : "Yuki runs on a private Cloudflare Worker and SQLite Durable Object inside your own account."}
                  </p>

                  <div className="mb-4 flex items-center justify-between gap-4 rounded-[var(--yk-radius-modal)] bg-control p-4">
                    {backendSyncing ? (
                      <div className="flex flex-col gap-1">
                        <span className="text-body font-medium text-primary">
                          Checking backend…
                        </span>
                        <span className="text-caption text-muted">
                          Getting your backend details.
                        </span>
                      </div>
                    ) : backend ? (
                      <div className="flex min-w-0 flex-col gap-1">
                        <span className="flex items-center gap-2 text-body font-medium text-primary">
                          <span className="size-2 shrink-0 rounded-full bg-[var(--yk-green)]" />
                          <span className="truncate">
                            {backendName(backend)}
                          </span>
                        </span>
                        <span className="truncate font-mono text-caption text-secondary">
                          {backendAddress(backend)}
                        </span>
                        <span className="text-caption text-muted">
                          Version {backend.deployedVersion ?? "unknown"}
                          {backend.kind === "self_hosted"
                            ? isLinkedServer(backend)
                              ? backend.updateAvailable && backend.latestVersion
                                ? ` — ${backend.latestVersion} available`
                                : " — up to date"
                              : " — you update it on your server"
                            : backend.updateAvailable && backend.latestVersion
                              ? ` — ${backend.latestVersion} available`
                              : " — up to date"}
                        </span>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1">
                        <span className="text-body font-medium text-primary">
                          {authEnabled ? "No backend connected" : "This server"}
                        </span>
                        <span className="font-mono text-caption text-secondary">
                          {authEnabled ? "Complete onboarding to deploy your Worker." : window.location.origin}
                        </span>
                      </div>
                    )}

                    {authEnabled && backend && backend.updateAvailable && (
                      linkedUpdateBlocked ? (
                        <p className="m-0 max-w-[260px] shrink-0 text-caption text-secondary">
                          {linkedUpdateMessage({ kind: "manual" })}
                        </p>
                      ) : (
                        <button
                          type="button"
                          disabled={upgrading}
                          onClick={() => void handleUpgradeBackend()}
                          className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-3.5 text-footnote font-medium text-white [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:opacity-45"
                        >
                          {upgrading
                            ? (updateStage ?? "Updating…")
                            : backend.latestVersion
                              ? `Update to ${backend.latestVersion}`
                              : "Update backend"}
                        </button>
                      )
                    )}
                  </div>

                  {upgradeError && (
                    <div className="mb-4 flex items-center justify-between gap-3 rounded-[var(--yk-radius-card)] bg-field px-3.5 py-2.5 text-footnote text-primary">
                      <span className="flex items-center gap-2">
                        <AppIcon icon={Alert02Icon} size={15} strokeWidth={1.5} className="text-[var(--yk-amber)]" />
                        {upgradeError}
                      </span>
                      {needsCfReconnect && (
                        <button
                          type="button"
                          onClick={() => void startCloudflareOAuth().catch((err) => toast.error(err instanceof Error ? err.message : "Could not reconnect Cloudflare."))}
                          className="inline-flex h-7 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium text-white [background:var(--yk-btn-primary)]"
                        >
                          Reconnect Cloudflare
                        </button>
                      )}
                    </div>
                  )}

                  {!authEnabled && (
                    <button
                      type="button"
                      onClick={() => void handleSignOutOfServer()}
                      className="inline-flex h-8 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-3 text-footnote font-medium text-secondary hover:bg-control-hover hover:text-primary"
                    >
                      Sign out of this server
                    </button>
                  )}

                  {authEnabled && backend && (
                    <button
                      type="button"
                      disabled={disconnectingBackend}
                      onClick={() => void handleDisconnectBackend()}
                      className="inline-flex h-8 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-3 text-footnote font-medium text-secondary hover:bg-control-hover hover:text-primary disabled:opacity-45"
                    >
                      {disconnectingBackend ? "Disconnecting…" : "Disconnect backend"}
                    </button>
                  )}

                  {backend && isLinkedServer(backend) && <ThisComputerSettings />}
                </section>
              </div>
            </div>
          )}

          {/* MAINTENANCE */}
          {!activePackageSection && section === "maintenance" && (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="max-w-[680px] px-4 pt-3 md:px-10 pb-16">
                <section className="mt-4">
                  <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
                    Backup
                  </h3>
                  <p className="mt-0 mb-3 text-footnote text-secondary">
                    Download a ZIP archive of your memory, skills, workspace files, routines, and
                    webhooks.
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleExportBackup()}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] border-0 bg-control px-3.5 text-footnote font-medium text-primary hover:bg-control-hover"
                  >
                    <AppIcon icon={Download01Icon} size={14} strokeWidth={1.5} />
                    Download backup (.zip)
                  </button>
                </section>

                <section className="mt-10">
                  <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
                    Diagnostics
                  </h3>
                  <div className="my-3.5 grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 rounded-[var(--yk-radius-modal)] bg-page p-4 text-footnote">
                    <span className="text-secondary">App version</span>
                    <code className="font-mono text-caption text-primary">
                      {CURRENT_RELEASE.version}
                    </code>
                    <span className="text-secondary">Backend</span>
                    <code className="truncate font-mono text-caption text-primary">
                      {backend?.backendOrigin ?? (authEnabled ? "Not connected" : window.location.origin)}
                    </code>
                    <span className="text-secondary">Providers</span>
                    <Skeleton
                      data={
                        providersQuery.isLoading
                          ? null
                          : providersQuery.isError
                            ? "Unavailable"
                            : `${connectedCount} connected (${connectedModels.length} models)`
                      }
                      sample="2 connected (14 models)"
                      label="Loading providers"
                    >
                      {(summary) => <code className="font-mono text-caption text-primary">{summary}</code>}
                    </Skeleton>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyDiagnostics()}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] border-0 bg-control px-3.5 text-footnote font-medium text-primary hover:bg-control-hover"
                  >
                    <AppIcon icon={Copy01Icon} size={14} strokeWidth={1.5} />
                    Copy diagnostics
                  </button>
                </section>

                <section className="mt-10">
                  <h3 className="m-0 mb-1 font-title text-heading font-normal text-primary">
                    This browser
                  </h3>
                  <p className="mt-0 mb-3 text-footnote text-secondary">
                    Clear cached UI state and reload a fresh bundle without touching your backend
                    data.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleClearBrowserCache()}
                      className="inline-flex h-8 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-3.5 text-footnote font-medium text-primary hover:bg-control-hover"
                    >
                      Clear browser cache &amp; reload
                    </button>
                    <button
                      type="button"
                      onClick={handleRestartOnboarding}
                      className="inline-flex h-8 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-3.5 text-footnote font-medium text-secondary hover:bg-control-hover hover:text-primary"
                    >
                      Restart onboarding
                    </button>
                  </div>
                </section>
              </div>
            </div>
          )}

          {/* LABS */}
          {!activePackageSection && section === "labs" && (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="max-w-[680px] px-4 pt-3 md:px-10 pb-16">
                <div className="mt-4 flex items-start gap-3.5 rounded-[var(--yk-radius-modal)] bg-[color-mix(in_srgb,var(--yk-a-500)_12%,transparent)] p-4">
                  <AppIcon
                    icon={MagicWand01Icon}
                    size={20}
                    strokeWidth={1.5}
                    className="mt-0.5 shrink-0 text-[var(--yk-a-300)]"
                  />
                  <div className="flex flex-col gap-0.5">
                    <span className="text-body font-medium text-primary">
                      Early experiments
                    </span>
                    <span className="text-footnote text-secondary">
                      Upcoming experimental features will appear here as opt-in toggles before they
                      ship by default.
                    </span>
                  </div>
                </div>
                <p className="mt-6 text-footnote text-muted">
                  No experimental flags are active in this release.
                </p>
              </div>
            </div>
          )}
        </div>
        </div>
      </DialogPopup>
    </Dialog>
  )
}
