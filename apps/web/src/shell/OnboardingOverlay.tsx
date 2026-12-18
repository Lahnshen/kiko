import {
  Alert02Icon,
  ArrowLeft01Icon,
  CloudIcon,
  ComputerIcon,
  Key01Icon,
  LinkSquare02Icon,
  Mail01Icon,
  RotateClockwiseIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { reconnectNow } from "~/backend/calls"
import { isConnected } from "~/backend/connection-model"
import { useAppStore } from "~/state/app-store"
import { useKikoAuth } from "~/backend/auth-react"
import type { AuthState } from "~/backend/AuthSession"
import { retireL0Paint } from "~/lib/l0"
import { markOnboardingDone } from "~/lib/onboarding-flag"
import { ConnectJobPanel } from "./ConnectJobPanel"
import { SelfHostedSetup } from "./SelfHostedSetup"
import { backendAddress, backendName } from "~/backend/backend-display"
import {
  CF_TOKEN_TEMPLATE_URL,
  clearPendingConnectJob,
  pendingConnectJob,
  startConnectJob,
  deployCloudflareBackend,
  probeCloudflareApiToken,
  startCloudflareOAuth,
} from "~/lib/cloudflare-onboarding"
import type { CloudflareAccount } from "@kiko/protocol"
import { cn } from "~/lib/utils"
import {
  useMcpServersQuery,
  useProviderOAuthStartMutation,
  useProviderOAuthStatusMutation,
  useProviderOAuthSubmitMutation,
  useProviderSetApiKeyMutation,
  useProvidersQuery,
  useSettingsUpdateMutation,
  type ProviderOAuthFlowSnapshot,
} from "~/state/queries"
import {
  ProviderOAuthFlowPanel,
  applyFlowSnapshot,
  useBoundedOAuthPolling,
} from "./provider-oauth"
import { reloadPage } from "~/lib/reload"

interface OnboardingProviderOption {
  readonly id: string
  readonly name: string
  readonly subtitle: string
  readonly kind: "oauth" | "api_key"
  readonly placeholder?: string
}

const PLAN_PROVIDERS: readonly OnboardingProviderOption[] = [
  {
    id: "openai-codex",
    name: "ChatGPT",
    subtitle: "Your Plus or Pro plan",
    kind: "oauth",
  },
  {
    id: "anthropic",
    name: "Claude",
    subtitle: "Your Pro or Max plan",
    kind: "oauth",
  },
]

const API_KEY_PROVIDERS: readonly OnboardingProviderOption[] = [
  {
    id: "openrouter",
    name: "OpenRouter",
    subtitle: "Many providers behind one key",
    kind: "api_key",
    placeholder: "sk-or-v1-...",
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    subtitle: "Fast OpenCode Go models with your key",
    kind: "api_key",
    placeholder: "Paste your OpenCode Go API key",
  },
]

const ONBOARDING_APPS = [
  { id: "x", name: "X", subtitle: "Post, reply and read mentions" },
  { id: "google", name: "Google Workspace", subtitle: "Gmail, Calendar and Drive" },
  { id: "notion", name: "Notion", subtitle: "Pages and databases" },
  { id: "telegram", name: "Telegram", subtitle: "Message Yuki from your phone" },
] as const

export interface OnboardingOverlayProps {
  readonly exiting?: boolean
  readonly onComplete?: () => void
  readonly onNavigateExplore?: () => void
  readonly onClearCallbackUrl?: () => void
}

/**
 * Lightweight static blurred app silhouette (matches the onboarding prototype & keyurbodar/kiko).
 * Renders zero real chat/sidebar components and fires zero background RPCs until onboarding finishes.
 */
function BlurredAppBackdrop({ exiting = false }: { readonly exiting?: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-0 flex select-none overflow-hidden bg-page blur-[10px] saturate-[0.75] transition-opacity duration-[420ms] ease-out",
        exiting ? "opacity-0" : "opacity-90",
      )}
    >
      {/* Left sidebar silhouette */}
      <div className="hidden w-[264px] shrink-0 flex-col gap-2 px-3 pt-3.5 pb-3 md:flex">
        <div className="mb-2 flex gap-1.5">
          <span className="h-8 flex-1 rounded-[var(--yk-radius-pill)] bg-control" />
          <span className="size-8 rounded-[var(--yk-radius-pill)] bg-control" />
        </div>
        <div className="mb-1 flex h-[54px] items-center gap-3 rounded-[var(--yk-radius-card)] bg-selected px-2.5">
          <span className="size-8 rounded-full bg-control-hover" />
          <div className="flex flex-1 flex-col gap-1.5">
            <span className="h-2.5 w-14 rounded-sm bg-white/16" />
            <span className="h-2 w-28 rounded-sm bg-white/10" />
          </div>
        </div>
        {[72, 64, 88, 108, 96, 80].map((w, idx) => (
          <div key={idx} className="flex h-8 items-center gap-2.5 px-2.5 opacity-60">
            <span className="size-3.5 rounded-sm bg-white/12" />
            <span className="h-2 rounded-sm bg-white/12" style={{ width: `${w}px` }} />
          </div>
        ))}
        <div className="mt-auto flex items-center gap-2.5 px-2.5 py-2 opacity-60">
          <span className="size-5 rounded-full bg-white/14" />
          <span className="h-2 w-20 rounded-sm bg-white/12" />
        </div>
      </div>

      {/* Main chat silhouette */}
      <div className="relative flex min-w-0 flex-1 flex-col">
        <div className="flex h-[52px] items-center px-5">
          <span className="h-2.5 w-16 rounded-sm bg-white/14" />
        </div>
        <div className="mx-auto flex w-full max-w-[680px] flex-1 flex-col justify-end gap-2 px-5 pb-28">
          <div className="h-9 w-48 rounded-[var(--yk-radius-bubble)] bg-bubble-yuki opacity-80" />
          <div className="h-14 w-[360px] max-w-full rounded-[var(--yk-radius-bubble)] bg-bubble-yuki opacity-80" />
          <div className="h-9 w-56 self-end rounded-[var(--yk-radius-bubble)] bg-bubble-me opacity-75" />
        </div>
        <div className="mx-auto mb-9 h-11 w-[calc(100%-40px)] max-w-[680px] rounded-[var(--yk-radius-composer)] bg-field opacity-85" />
      </div>
    </div>
  )
}

function StepProgress({
  step,
  onRestart,
}: {
  readonly step: number
  readonly onRestart?: () => void
}) {
  return (
    <div className="mb-[18px] flex items-center gap-3">
      <div className="flex flex-1 gap-1">
        {[0, 1, 2, 3].map((idx) => (
          <span
            key={idx}
            className={cn(
              "h-[3px] flex-1 rounded-[2px] transition-colors duration-base",
              idx <= step ? "[background:var(--yk-btn-primary)]" : "bg-control",
            )}
          />
        ))}
      </div>
      <span className="text-caption text-muted">{step + 1} of 4</span>
      {step > 0 && onRestart && (
        <button
          type="button"
          onClick={onRestart}
          title="Restart onboarding"
          className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-1.5 text-caption text-muted transition-colors duration-fast hover:bg-hover hover:text-primary"
        >
          <AppIcon icon={RotateClockwiseIcon} size={11} strokeWidth={1.5} />
          Restart
        </button>
      )}
    </div>
  )
}

interface SignInNoticeContent {
  readonly title: string
  readonly detail: string
  readonly retry: boolean
  /** Hides the sign-in buttons: they cannot work, or the user is already being signed in. */
  readonly blocking: boolean
}

/** What step 0 says while Clerk loads or after it failed, so sign-in never silently does nothing (H3, H10). */
function signInNotice(state: AuthState, hintUserId: string | null): SignInNoticeContent | null {
  if (state._tag === "Unavailable")
    return {
      title: "Sign-in service unreachable",
      detail: "Yuki couldn't reach the sign-in service. An ad blocker, a firewall or your network may be blocking it.",
      retry: true,
      blocking: true,
    }
  if (state._tag !== "Loading") return null
  if (hintUserId)
    return state.slow
      ? { title: "Signing in is taking longer than usual", detail: "The sign-in service is slow to answer.", retry: true, blocking: true }
      : { title: "Signing you in…", detail: "Checking your account.", retry: false, blocking: true }
  return state.slow
    ? { title: "Sign-in is slow to load", detail: "The sign-in service is slow to answer. Your click opens sign-in once it arrives.", retry: true, blocking: false }
    : null
}

function SignInNotice({ notice }: { readonly notice: SignInNoticeContent }) {
  return (
    <div role="status" className="mb-3 flex items-start gap-3 rounded-[var(--yk-radius-card)] bg-field px-3.5 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-footnote font-medium text-primary">{notice.title}</span>
        <span className="text-caption text-secondary">{notice.detail}</span>
      </div>
      {notice.retry && (
        <button
          type="button"
          onClick={() => reloadPage("sign-in-unavailable")}
          className="inline-flex h-8 shrink-0 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-3 text-footnote font-medium text-primary transition-colors duration-base hover:bg-hover"
        >
          Retry
        </button>
      )}
    </div>
  )
}

export function OnboardingOverlay({
  exiting = false,
  onComplete,
  onNavigateExplore,
  onClearCallbackUrl,
}: OnboardingOverlayProps) {
  const { enabled, state: authState, hintUserId, isLoaded, isSignedIn, userId, backend, getToken, openSignIn, preloadSignIn, refreshBackend, signOut } =
    useKikoAuth()
  const authNotice = signInNotice(authState, hintUserId)
  // Onboarding is on screen: the cached-app L0 paint must not cover it.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- removes the inline L0 boot paint from the DOM once the overlay has laid out
  useLayoutEffect(() => retireL0Paint(true), [])
  const [step, setStep] = useState(0)
  const [emailMode, setEmailMode] = useState(false)
  const [email, setEmail] = useState("")
  const [signIn, setSignIn] = useState<"idle" | "opening" | "failed">("idle")
  const triggerSignIn = (opts?: { readonly email?: string }) => {
    setSignIn("opening")
    openSignIn(opts).then(
      () => setSignIn("idle"),
      () => setSignIn("failed"),
    )
  }
  const signInLabel = (idle: string) => (signIn === "opening" ? "Opening sign-in…" : signIn === "failed" ? "Try again" : idle)

  // Step 1 — Cloudflare OAuth / API token connect state
  const [cfPhase, setCfPhase] = useState<"idle" | "redirecting" | "exchanging" | "deploying" | "choose_account">("idle")
  const [cfError, setCfError] = useState<string | null>(null)
  const [tokenMode, setTokenMode] = useState(false)
  const [serverMode, setServerMode] = useState(false)
  const [cfTokenDraft, setCfTokenDraft] = useState("")
  const [pendingGrant, setPendingGrant] = useState<{
    readonly accessToken: string
    readonly refreshToken: string | null
    readonly accounts: readonly CloudflareAccount[]
  } | null>(null)
  const callbackStartedRef = useRef(false)
  // A connect job outlives the tab: resume watching the one this browser started (C5).
  const [connectJobId, setConnectJobId] = useState<string | null>(() => pendingConnectJob())
  const finishConnectJob = useCallback(() => {
    clearPendingConnectJob()
    setConnectJobId(null)
    void refreshBackend().then(() => setStep(1))
  }, [refreshBackend])
  const finishLinkedServer = useCallback(async () => {
    if (await refreshBackend()) {
      setStep(1)
      return
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 1_500))
    if (await refreshBackend()) {
      setStep(1)
      return
    }
    throw new Error("Your server is linked, but the app could not load it yet.")
  }, [refreshBackend])
  const startOverConnectJob = useCallback(() => {
    clearPendingConnectJob()
    setConnectJobId(null)
  }, [])

  // Step 2 — live pi-ai provider auth state
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null)
  const [apiKeyDraft, setApiKeyDraft] = useState("")
  const [providerError, setProviderError] = useState<string | null>(null)
  const [oauthFlow, setOauthFlow] = useState<ProviderOAuthFlowSnapshot | null>(null)
  const [wakeWarning, setWakeWarning] = useState<string | null>(null)
  const [oauthCode, setOauthCode] = useState("")

  // Step 4 — selected live model
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  const [waking, setWaking] = useState(false)

  // Provider metadata starts as soon as the signed-in user's backend is known, before step 1 paints.
  const canQueryBackend = !enabled || (isSignedIn && Boolean(backend))
  const providersQuery = useProvidersQuery(canQueryBackend)
  const mcpQuery = useMcpServersQuery(canQueryBackend && step >= 2)
  const setApiKeyMutation = useProviderSetApiKeyMutation()
  const oauthStartMutation = useProviderOAuthStartMutation()
  const oauthSubmitMutation = useProviderOAuthSubmitMutation()
  const oauthStatusMutation = useProviderOAuthStatusMutation()
  const updateSettingsMutation = useSettingsUpdateMutation()

  const deployToAccount = async (
    clerkToken: string,
    accessToken: string,
    refreshToken: string | null,
    account: CloudflareAccount,
  ) => {
    setCfPhase("deploying")
    await deployCloudflareBackend(clerkToken, {
      cfAccessToken: accessToken,
      cfRefreshToken: refreshToken,
      accountId: account.id,
      ...(account.subdomain ? { subdomain: account.subdomain } : {}),
      preferR2: account.r2Enabled,
    })
    setPendingGrant(null)
    setCfPhase("idle")
    setCfError(null)
    onClearCallbackUrl?.()
    setStep(1)
  }

  // Handle `/connect/callback?code=...&state=...` seamlessly inside Step 1 without ever showing AppShell
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- consumes the OAuth callback query on window.location once Clerk has loaded
  useEffect(() => {
    if (typeof window === "undefined") return
    if (window.location.pathname !== "/connect/callback") return
    if (!isLoaded) return

    const params = new URLSearchParams(window.location.search)
    const errParam = params.get("error")
    const errDesc = params.get("error_description")
    const code = params.get("code")
    const state = params.get("state")

    if (errParam) {
      setCfPhase("idle")
      setCfError(errDesc || `Cloudflare OAuth returned: ${errParam}`)
      onClearCallbackUrl?.()
      return
    }
    if (!code) {
      setCfPhase("idle")
      setCfError("Missing authorization code from Cloudflare. Please try connecting again.")
      onClearCallbackUrl?.()
      return
    }
    if (!isSignedIn || callbackStartedRef.current) return
    callbackStartedRef.current = true
    // Strip single-use `?code=...` from the URL bar immediately so refreshes never replay a spent code.
    onClearCallbackUrl?.()

    void (async () => {
      try {
        const token = await getToken()
        if (!token) throw new Error("Sign in first to connect your Cloudflare account.")
        setCfError(null)
        setConnectJobId(await startConnectJob(token, { code, state }))
      } catch (err) {
        setCfPhase("idle")
        setCfError(err instanceof Error ? err.message : String(err))
      }
    })()
  }, [isLoaded, isSignedIn, getToken, onClearCallbackUrl])

  // Auto-advance from Step 1 once signed in AND Cloudflare backend is connected (unless user clicked Back)
  const [autoAdvanced, setAutoAdvanced] = useState(false)
  if (!autoAdvanced && step === 0 && isSignedIn && backend && cfPhase === "idle") {
    setAutoAdvanced(true)
    setStep(1)
  }

  // Bounded polling of the active OAuth flow (keyed strictly by flowId).
  const oauthFlowId = oauthFlow?.flowId ?? null
  const oauthInitialAuthUrl = oauthFlow?.authUrl ?? null
  useBoundedOAuthPolling({
    flowId: oauthFlowId,
    initialAuthUrl: oauthInitialAuthUrl,
    poll: oauthStatusMutation.mutateAsync,
    onSnapshot: (res) => {
      setOauthFlow((cur) => (cur && cur.flowId === res.flowId ? applyFlowSnapshot(res) : cur))
    },
    onCompleted: () => {
      setOauthFlow(null)
      setOauthCode("")
      setProviderError(null)
      void providersQuery.refetch()
    },
    onFailed: (res) => {
      setProviderError(res.error ?? "Sign-in did not complete. Please try again.")
      setOauthFlow(null)
      setOauthCode("")
    },
    onExhausted: (err) => {
      setOauthFlow(null)
      setOauthCode("")
      setProviderError(
        `${err instanceof Error ? err.message : "Sign-in polling stopped."} Tap the provider to retry.`,
      )
    },
  })

  const connectedProviders = useMemo(() => {
    const map = new Map<string, { readonly connected: boolean; readonly authKind: string | null }>()
    for (const p of providersQuery.data ?? []) {
      map.set(p.id, { connected: p.configured, authKind: p.authType })
    }
    return map
  }, [providersQuery.data])

  const liveModels = useMemo(() => {
    const providers = providersQuery.data ?? []
    const connected = providers.filter((p) => p.configured && p.models.length > 0)
    return connected.flatMap((p) =>
      p.models.map((m) => ({
        key: `${p.id}/${m.id}`,
        providerName: p.name,
        name: m.name,
        reasoning: m.reasoning,
      })),
    )
  }, [providersQuery.data])

  const modelChoice = liveModels.some((m) => m.key === selectedModel) ? selectedModel : (liveModels[0]?.key ?? null)

  const connectedMcpNames = new Set(
    (mcpQuery.data ?? [])
      .filter((s) => s.enabled)
      .map((s) => s.name.trim().toLowerCase()),
  )

  const handleRestart = () => {
    setAutoAdvanced(true)
    setStep(0)
    setCfError(null)
    setProviderError(null)
    setOauthFlow(null)
    setOauthCode("")
    setCfTokenDraft("")
    setApiKeyDraft("")
    setSelectedModel("")
    setWakeWarning(null)
    setExpandedProvider(null)
    setTokenMode(false)
    setServerMode(false)
  }

  const handleConnectCloudflare = async () => {
    setCfError(null)
    setCfPhase("redirecting")
    try {
      await startCloudflareOAuth()
    } catch (err) {
      setCfError(err instanceof Error ? err.message : String(err))
      setCfPhase("idle")
    }
  }

  const handleConnectApiToken = async () => {
    const raw = cfTokenDraft.trim()
    if (!raw) {
      setCfError("Paste a Cloudflare API token first.")
      return
    }
    setCfError(null)
    setCfPhase("exchanging")
    try {
      const clerkToken = await getToken()
      if (!clerkToken) throw new Error("Sign in first to connect your Cloudflare account.")
      const accounts = await probeCloudflareApiToken(clerkToken, raw)
      if (accounts.length === 0) {
        throw new Error("That token has no accessible Cloudflare accounts.")
      }
      if (accounts.length > 1) {
        setPendingGrant({
          accessToken: raw,
          refreshToken: null,
          accounts,
        })
        setCfPhase("choose_account")
        return
      }
      await deployToAccount(clerkToken, raw, null, accounts[0]!)
    } catch (err) {
      setCfPhase("idle")
      setCfError(err instanceof Error ? err.message : String(err))
    }
  }

  const handlePickAccount = async (account: CloudflareAccount) => {
    if (!pendingGrant) return
    setCfError(null)
    try {
      const clerkToken = await getToken()
      if (!clerkToken) throw new Error("Sign in first.")
      await deployToAccount(
        clerkToken,
        pendingGrant.accessToken,
        pendingGrant.refreshToken,
        account,
      )
    } catch (err) {
      setCfPhase("idle")
      setCfError(err instanceof Error ? err.message : String(err))
    }
  }

  const waitForBackendReady = async (timeoutMs = 12_000): Promise<boolean> => {
    if (isConnected(useAppStore.getState().connection)) return true
    reconnectNow()
    return await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => {
        unsub()
        resolve(isConnected(useAppStore.getState().connection))
      }, timeoutMs)
      const unsub = useAppStore.subscribe((state) => {
        if (isConnected(state.connection)) {
          window.clearTimeout(timer)
          unsub()
          resolve(true)
        }
      })
    })
  }

  const handleStartOAuth = async (providerId: string) => {
    setProviderError(null)
    setExpandedProvider(providerId)
    try {
      const ready = await waitForBackendReady()
      if (!ready) {
        setProviderError("Still connecting to your new Yuki backend. Please click Sign in again in a second.")
        return
      }
      const res = await oauthStartMutation.mutateAsync(providerId)
      if (res.status === "completed") {
        setOauthFlow(null)
        void providersQuery.refetch()
        return
      }
      if (res.status === "failed") {
        setProviderError(res.error ?? "OAuth sign-in failed")
        return
      }
      setOauthCode("")
      setOauthFlow(applyFlowSnapshot(res, providerId))
      if (res.authUrl) {
        window.open(res.authUrl, "_blank", "noopener,noreferrer")
      }
    } catch (err) {
      setProviderError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSubmitOAuthPrompt = async (submittedValue?: string) => {
    const value = (submittedValue ?? oauthCode).trim()
    if (!oauthFlow || !value || oauthSubmitMutation.isPending) return
    setProviderError(null)
    try {
      const res = await oauthSubmitMutation.mutateAsync({
        flowId: oauthFlow.flowId,
        value,
      })
      if (res.status === "completed") {
        setOauthFlow(null)
        setOauthCode("")
        void providersQuery.refetch()
      } else if (res.status === "failed") {
        setProviderError(res.error ?? "Invalid code")
        setOauthFlow(null)
        setOauthCode("")
      } else {
        setOauthFlow(applyFlowSnapshot(res, oauthFlow.providerId))
        setOauthCode("")
      }
    } catch (err) {
      setProviderError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancelOAuth = () => {
    setOauthFlow(null)
    setOauthCode("")
  }

  const handleSaveApiKey = async (providerId: string) => {
    const trimmed = apiKeyDraft.trim()
    if (!trimmed) {
      setProviderError("Paste an API key first.")
      return
    }
    setProviderError(null)
    try {
      const ready = await waitForBackendReady()
      if (!ready) {
        setProviderError("Still connecting to your new Yuki backend. Please click Connect again in a second.")
        return
      }
      await setApiKeyMutation.mutateAsync({ providerId, apiKey: trimmed })
      setApiKeyDraft("")
      setExpandedProvider(null)
    } catch (err) {
      setProviderError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleWakeYuki = async () => {
    setWaking(true)
    setWakeWarning(null)
    try {
      if (modelChoice && canQueryBackend) {
        await updateSettingsMutation.mutateAsync({ model: modelChoice })
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setWakeWarning(`Couldn’t save your default model (${message}). You can pick one later in Settings.`)
      toast.error("Couldn’t save your default model", message)
    } finally {
      markOnboardingDone(userId)
      setWaking(false)
      onComplete?.()
    }
  }

  return (
    <div
      data-onboarding-overlay=""
      className={cn(
        "fixed inset-0 z-50 flex items-center justify-center overflow-y-auto px-4 pt-12 pb-6 transition-opacity duration-[420ms] ease-out sm:p-4",
        exiting ? "pointer-events-none opacity-0" : "opacity-100",
      )}
    >
      <BlurredAppBackdrop exiting={exiting} />

      {/* Subtle Dusk radial scrim */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(420px 300px at 50% 36%, color-mix(in srgb, var(--yk-a-400) 16%, transparent), transparent 70%), color-mix(in srgb, #000 34%, transparent)",
        }}
      />

      <div className="pointer-events-none fixed top-[22px] left-7 z-10 font-title text-heading text-primary max-sm:hidden">
        Yuki
      </div>

      <div
        className={cn(
          "relative z-10 my-auto w-full max-w-[440px] pt-[58px] transition-[opacity,transform] duration-200 ease-out",
          exiting ? "translate-y-2 scale-[0.97] opacity-0" : "translate-y-0 scale-100 opacity-100",
        )}
      >
        <img
          src="/brand/yuki-fuji.svg"
          alt="Yuki"
          className="pointer-events-none absolute top-0 left-1/2 z-20 h-[104px] w-[104px] -translate-x-1/2 select-none"
        />

        <div className="rounded-[var(--yk-radius-modal)] bg-overlay px-7 pt-[58px] pb-6 shadow-modal">
          <StepProgress step={step} onRestart={handleRestart} />

          {step === 0 && (
            <div>
              <h1 className="m-0 font-title text-title font-normal text-primary">
                Meet Yuki.
              </h1>
              <p className="mt-1.5 mb-[22px] text-body text-secondary">
                {!isSignedIn
                  ? "She’s asleep for now. Sign in and she’ll start waking up."
                  : backend
                    ? backend.kind === "self_hosted"
                      ? "Your own Kiko server is connected and ready."
                      : "Your private Cloudflare backend is connected and ready."
                    : serverMode
                      ? "Run Yuki on your own computer or server."
                      : "Run Yuki on your own computer or server. One command sets it up, and only you can use it. Or run her on your Cloudflare account."}
              </p>

              {authNotice && <SignInNotice notice={authNotice} />}
              {signIn === "failed" && !authNotice && (
                <SignInNotice
                  notice={{
                    title: "Sign-in didn't open",
                    detail: "Yuki couldn't reach the sign-in service. Check your connection, then try again.",
                    retry: false,
                    blocking: false,
                  }}
                />
              )}
              {authNotice?.blocking ? null : !isSignedIn ? (
                emailMode ? (
                  <div className="flex flex-col gap-2">
                    <label className="flex h-10 items-center rounded-[var(--yk-radius-pill)] bg-field px-3 transition-colors duration-base focus-within:bg-raised">
                      <input
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && email.includes("@")) {
                            triggerSignIn({ email })
                          }
                        }}
                        placeholder="you@domain.com"
                        aria-label="Email"
                        className="w-full border-0 bg-transparent text-body text-primary placeholder:text-muted focus:outline-none"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={!email.includes("@")}
                      onClick={() => triggerSignIn({ email })}
                      onPointerEnter={preloadSignIn}
                      className="inline-flex h-10 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:cursor-default disabled:opacity-45"
                    >
                      {signInLabel("Continue")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEmailMode(false)}
                      className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-primary transition-colors duration-base hover:bg-hover"
                    >
                      Other ways to sign in
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={() => triggerSignIn()}
                      onPointerEnter={preloadSignIn}
                      onPointerDown={preloadSignIn}
                      className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                    >
                      {signInLabel("Continue with Google")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEmailMode(true)}
                      className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 bg-control text-body font-medium text-primary transition-colors duration-base hover:bg-control-hover"
                    >
                      <AppIcon icon={Mail01Icon} size={15} strokeWidth={1.5} />
                      Continue with email
                    </button>
                  </div>
                )
              ) : connectJobId ? (
                <ConnectJobPanel jobId={connectJobId} onDone={finishConnectJob} onStartOver={startOverConnectJob} />
              ) : cfPhase === "exchanging" || cfPhase === "deploying" ? (
                <div className="flex flex-col gap-3 rounded-[var(--yk-radius-card)] bg-field p-4">
                  <span className="text-body font-medium text-primary">
                    {cfPhase === "exchanging"
                      ? "Connecting your Cloudflare account…"
                      : "Deploying your private Yuki backend…"}
                  </span>
                  <div className="h-[3px] w-full overflow-hidden rounded-full bg-control">
                    <div
                      className="h-full w-full origin-left rounded-full transition-transform duration-slow ease-out [background:var(--yk-btn-primary)]"
                      style={{ transform: `scaleX(${cfPhase === "exchanging" ? 0.44 : 0.82})` }}
                    />
                  </div>
                  <span className="text-caption text-muted">
                    Setting up your Worker, SQLite Durable Object, and storage.
                  </span>
                </div>
              ) : cfPhase === "choose_account" && pendingGrant ? (
                <div className="flex flex-col gap-2">
                  <span className="text-caption text-muted">Choose a Cloudflare account</span>
                  <div className="-mx-2.5 flex max-h-[40dvh] flex-col gap-0.5 overflow-y-auto">
                    {pendingGrant.accounts.map((acc) => (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => void handlePickAccount(acc)}
                        className="flex min-h-12 w-full cursor-pointer items-center justify-between rounded-[var(--yk-radius-card)] border-0 bg-transparent px-2.5 text-left transition-colors duration-base hover:bg-hover"
                      >
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate text-body font-medium text-primary">
                            {acc.name}
                          </span>
                          <span className="text-caption text-muted">
                            {acc.existingWorker ? "Existing Yuki worker found" : "New private backend"}
                          </span>
                        </div>
                        <span className="text-caption text-secondary">Select</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : backend ? (
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-2.5 rounded-[var(--yk-radius-card)] bg-field px-3.5 py-3">
                    <span className="size-2 shrink-0 rounded-full bg-[var(--yk-green)]" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-footnote font-medium text-primary">
                        {backendName(backend)}
                      </span>
                      <span className="truncate font-mono text-caption text-muted">
                        {backendAddress(backend)}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="inline-flex h-10 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                  >
                    Continue
                  </button>
                </div>
              ) : serverMode ? (
                <SelfHostedSetup
                  getToken={getToken}
                  onLinked={finishLinkedServer}
                  onConnected={() => setStep(1)}
                  onBack={() => {
                    setServerMode(false)
                    setCfError(null)
                  }}
                />
              ) : tokenMode ? (
                <div className="flex flex-col gap-2.5">
                  <a
                    href={CF_TOKEN_TEMPLATE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-footnote font-medium text-[var(--yk-a-300)] no-underline hover:underline"
                  >
                    <AppIcon icon={LinkSquare02Icon} size={14} strokeWidth={1.5} />
                    Create a Cloudflare API token with the required permissions
                  </a>
                  <label className="flex h-10 items-center rounded-[var(--yk-radius-pill)] bg-field px-3 transition-colors duration-base focus-within:bg-raised">
                    <input
                      type="password"
                      value={cfTokenDraft}
                      onChange={(e) => setCfTokenDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleConnectApiToken()
                      }}
                      placeholder="Paste Cloudflare API token"
                      aria-label="Cloudflare API token"
                      className="w-full border-0 bg-transparent font-mono text-footnote text-primary placeholder:text-muted focus:outline-none"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => void handleConnectApiToken()}
                    className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                  >
                    <AppIcon icon={Key01Icon} size={15} strokeWidth={1.5} />
                    Connect with token
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTokenMode(false)
                      setCfError(null)
                    }}
                    className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-secondary hover:bg-hover hover:text-primary"
                  >
                    Back to Cloudflare sign-in
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {pendingGrant && pendingGrant.accounts[0] && (
                    <button
                      type="button"
                      onClick={() => void handlePickAccount(pendingGrant.accounts[0]!)}
                      className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                    >
                      <AppIcon icon={CloudIcon} size={16} strokeWidth={1.5} />
                      Retry deploying to {pendingGrant.accounts[0].name}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setServerMode(true)
                      setCfError(null)
                    }}
                    className={cn(
                      "inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 text-body font-medium transition-colors duration-base",
                      pendingGrant
                        ? "bg-control text-primary hover:bg-control-hover"
                        : "text-white [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]",
                    )}
                  >
                    <AppIcon icon={ComputerIcon} size={16} strokeWidth={1.5} />
                    Use your computer or server
                  </button>
                  <div
                    role="separator"
                    className="my-1 flex items-center gap-3 text-caption text-muted"
                  >
                    <span className="h-px flex-1 bg-hairline" />
                    or
                    <span className="h-px flex-1 bg-hairline" />
                  </div>
                  <button
                    type="button"
                    disabled={cfPhase === "redirecting"}
                    onClick={() => void handleConnectCloudflare()}
                    className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--yk-radius-pill)] border-0 bg-control text-body font-medium text-primary transition-colors duration-base hover:bg-control-hover disabled:cursor-default disabled:opacity-45"
                  >
                    <AppIcon icon={CloudIcon} size={16} strokeWidth={1.5} />
                    {cfPhase === "redirecting"
                      ? "Redirecting to Cloudflare…"
                      : "Connect Cloudflare"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTokenMode(true)
                      setCfError(null)
                    }}
                    className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary"
                  >
                    Paste a Cloudflare API token
                  </button>
                </div>
              )}

              {cfError && (
                <div className="mt-3 flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
                  <AppIcon
                    icon={Alert02Icon}
                    size={14}
                    strokeWidth={1.5}
                    className="mt-0.5 shrink-0 text-[var(--yk-amber)]"
                  />
                  <span>{cfError}</span>
                </div>
              )}

              {isSignedIn ? (
                <div className="mt-4 flex items-center justify-center">
                  <button
                    type="button"
                    onClick={() => void signOut()}
                    className="cursor-pointer border-0 bg-transparent text-caption text-muted hover:text-primary"
                  >
                    Sign out or switch account
                  </button>
                </div>
              ) : (
                <p className="mt-4 text-center text-caption text-muted">
                  By continuing you agree to Yuki’s Terms and Privacy Policy.
                </p>
              )}
            </div>
          )}

          {step === 1 && (
            <div>
              <h1 className="m-0 font-title text-title font-normal text-primary">
                Where should she think?
              </h1>
              <p className="mt-1.5 mb-5 text-body text-secondary">
                Yuki runs on your own model account. Use a plan you already pay for, or an API key.
              </p>

              {providersQuery.isLoading ? (
                <div aria-hidden="true" className="mb-3 flex flex-col gap-2">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="h-12 w-full animate-pulse rounded-[var(--yk-radius-card)] bg-field" />
                  ))}
                </div>
              ) : providersQuery.isError ? (
                <div className="mb-3 flex items-center justify-between gap-3 rounded-[var(--yk-radius-card)] bg-field px-3 py-2.5 text-footnote text-primary">
                  <span>Couldn’t load providers.</span>
                  <button
                    type="button"
                    onClick={() => void providersQuery.refetch()}
                    className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover"
                  >
                    Retry
                  </button>
                </div>
              ) : null}

              <div className="-mx-2.5 flex flex-col gap-0.5">
                <span className="mx-2.5 mb-1 text-caption text-muted">Use a plan you have</span>
                {PLAN_PROVIDERS.map((prov) => {
                  const isConnected = Boolean(connectedProviders.get(prov.id)?.connected)
                  const isPendingFlow = oauthFlow?.providerId === prov.id
                  return (
                    <div key={prov.id} className="flex flex-col">
                      <button
                        type="button"
                        disabled={oauthStartMutation.isPending || oauthSubmitMutation.isPending}
                        onClick={() => void handleStartOAuth(prov.id)}
                        className={cn(
                          "flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-[var(--yk-radius-card)] border-0 px-2.5 text-left transition-colors duration-base",
                          isConnected
                            ? "bg-selected [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                            : "bg-transparent hover:bg-hover",
                        )}
                      >
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="text-body font-medium text-primary">{prov.name}</span>
                          <span className="text-caption text-muted">{prov.subtitle}</span>
                        </div>
                        {isConnected ? (
                          <AppIcon
                            icon={Tick02Icon}
                            size={16}
                            strokeWidth={1.5}
                            className="text-[var(--yk-a-300)]"
                          />
                        ) : (
                          <span className="text-caption text-secondary">
                            {isPendingFlow ? "Waiting…" : "Sign in"}
                          </span>
                        )}
                      </button>

                      {isPendingFlow && oauthFlow && (
                        <div className="mx-2.5 my-1.5">
                          <ProviderOAuthFlowPanel
                            flow={oauthFlow}
                            value={oauthCode}
                            onValueChange={setOauthCode}
                            onSubmit={(submitted) => handleSubmitOAuthPrompt(submitted)}
                            onCancel={handleCancelOAuth}
                            pending={oauthStartMutation.isPending || oauthSubmitMutation.isPending}
                          />
                        </div>
                      )}
                    </div>
                  )
                })}

                <span className="mx-2.5 mt-2.5 mb-1 text-caption text-muted">Or an API key</span>
                {API_KEY_PROVIDERS.map((prov) => {
                  const isConnected = Boolean(connectedProviders.get(prov.id)?.connected)
                  const isExpanded = expandedProvider === prov.id
                  return (
                    <div key={prov.id} className="flex flex-col">
                      <button
                        type="button"
                        onClick={() => {
                          setProviderError(null)
                          setApiKeyDraft("")
                          setExpandedProvider(isExpanded ? null : prov.id)
                        }}
                        className={cn(
                          "flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-[var(--yk-radius-card)] border-0 px-2.5 text-left transition-colors duration-base",
                          isConnected
                            ? "bg-selected [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                            : "bg-transparent hover:bg-hover",
                        )}
                      >
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="text-body font-medium text-primary">{prov.name}</span>
                          <span className="text-caption text-muted">{prov.subtitle}</span>
                        </div>
                        {isConnected && (
                          <AppIcon
                            icon={Tick02Icon}
                            size={16}
                            strokeWidth={1.5}
                            className="text-[var(--yk-a-300)]"
                          />
                        )}
                      </button>

                      {isExpanded && (
                        <div className="mx-2.5 my-1.5 flex items-center gap-1.5 rounded-[var(--yk-radius-card)] bg-field p-2">
                          <input
                            type="password"
                            value={apiKeyDraft}
                            onChange={(e) => setApiKeyDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void handleSaveApiKey(prov.id)
                            }}
                            placeholder={prov.placeholder}
                            className="h-8 flex-1 rounded-[var(--yk-radius-pill)] border-0 bg-raised px-2.5 text-footnote text-primary placeholder:text-muted focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={setApiKeyMutation.isPending}
                            onClick={() => void handleSaveApiKey(prov.id)}
                            className="inline-flex h-8 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-3 text-caption font-medium text-white [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:opacity-45"
                          >
                            {setApiKeyMutation.isPending ? "Checking…" : "Connect"}
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              {providerError && (
                <div className="mt-3 flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
                  <AppIcon
                    icon={Alert02Icon}
                    size={14}
                    strokeWidth={1.5}
                    className="mt-0.5 shrink-0 text-[var(--yk-amber)]"
                  />
                  <span>{providerError}</span>
                </div>
              )}

              <div className="mt-[22px] flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setStep(0)}
                  className="-ml-2 mr-auto inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2 text-caption font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary"
                >
                  <AppIcon icon={ArrowLeft01Icon} size={12} strokeWidth={1.5} />
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="inline-flex h-7 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-footnote font-medium text-primary transition-colors duration-base hover:bg-hover"
                >
                  Skip for now
                </button>
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="inline-flex h-[34px] cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-3.5 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                >
                  Continue
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div>
              <h1 className="m-0 font-title text-title font-normal text-primary">
                Where does she work?
              </h1>
              <p className="mt-1.5 mb-5 text-body text-secondary">
                Connect the apps Yuki works in. You can add more any time from Explore.
              </p>

              {mcpQuery.isLoading ? (
                <div aria-hidden="true" className="mb-3 flex flex-col gap-2">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="h-12 w-full animate-pulse rounded-[var(--yk-radius-card)] bg-field" />
                  ))}
                </div>
              ) : mcpQuery.isError ? (
                <div className="mb-3 flex items-center justify-between gap-3 rounded-[var(--yk-radius-card)] bg-field px-3.5 py-2.5 text-footnote text-primary">
                  <span>Couldn’t load your connected apps.</span>
                  <button
                    type="button"
                    onClick={() => void mcpQuery.refetch()}
                    className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-2.5 text-caption font-medium text-primary hover:bg-control-hover"
                  >
                    Retry
                  </button>
                </div>
              ) : null}

              <div className="-mx-2.5 flex flex-col gap-0.5">
                {ONBOARDING_APPS.map((app) => {
                  const needle = app.id.toLowerCase()
                  const isConnected = Array.from(connectedMcpNames).some(
                    (n) => n === needle || n === app.name.toLowerCase() || n.split(/[\s\-_/]+/).includes(needle),
                  )
                  return (
                    <div
                      key={app.id}
                      className="flex min-h-12 items-center gap-3 rounded-[var(--yk-radius-card)] px-2.5 transition-colors duration-base hover:bg-hover"
                    >
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="text-body font-medium text-primary">{app.name}</span>
                        <span className="text-caption text-muted">{app.subtitle}</span>
                      </div>
                      {isConnected ? (
                        <span className="inline-flex items-center gap-1.5 text-caption text-secondary">
                          <AppIcon
                            icon={Tick02Icon}
                            size={14}
                            strokeWidth={1.5}
                            className="text-[var(--yk-green)]"
                          />
                          Connected
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            markOnboardingDone(userId)
                            onComplete?.()
                            onNavigateExplore?.()
                          }}
                          className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-control px-2.5 text-caption font-medium text-primary transition-colors duration-base hover:bg-control-hover"
                        >
                          Connect
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="mt-[22px] flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="-ml-2 mr-auto inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2 text-caption font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary"
                >
                  <AppIcon icon={ArrowLeft01Icon} size={12} strokeWidth={1.5} />
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex h-7 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-footnote font-medium text-primary transition-colors duration-base hover:bg-hover"
                >
                  Skip for now
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex h-[34px] cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-3.5 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                >
                  Continue
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div>
              <h1 className="m-0 font-title text-title font-normal text-primary">
                Choose how she thinks.
              </h1>
              <p className="mt-1.5 mb-5 text-body text-secondary">
                You can switch any time from the composer.
              </p>

              <div className="-mx-2.5 flex max-h-[240px] flex-col gap-0.5 overflow-y-auto">
                {liveModels.length > 0 ? (
                  liveModels.map((m) => {
                    const active = modelChoice === m.key
                    return (
                      <button
                        key={m.key}
                        type="button"
                        onClick={() => setSelectedModel(m.key)}
                        className={cn(
                          "flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-[var(--yk-radius-card)] border-0 px-2.5 text-left transition-colors duration-base",
                          active
                            ? "bg-selected [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                            : "bg-transparent hover:bg-hover",
                        )}
                      >
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-body font-medium text-primary">
                            {m.name}
                          </span>
                          <span className="truncate text-caption text-muted">
                            {m.providerName}
                            {m.reasoning ? ", reasoning" : ""}
                          </span>
                        </div>
                        {active && (
                          <AppIcon
                            icon={Tick02Icon}
                            size={16}
                            strokeWidth={1.5}
                            className="shrink-0 text-[var(--yk-a-300)]"
                          />
                        )}
                      </button>
                    )
                  })
                ) : (
                  <p className="px-2.5 py-4 text-footnote text-muted">
                    No provider connected yet. You can connect a model account anytime in Settings.
                  </p>
                )}
              </div>

              {wakeWarning && (
                <div className="mt-3 flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
                  <AppIcon
                    icon={Alert02Icon}
                    size={14}
                    strokeWidth={1.5}
                    className="mt-0.5 shrink-0 text-[var(--yk-amber)]"
                  />
                  <span>{wakeWarning}</span>
                </div>
              )}

              <div className="mt-[22px] flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="-ml-2 mr-auto inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2 text-caption font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary"
                >
                  <AppIcon icon={ArrowLeft01Icon} size={12} strokeWidth={1.5} />
                  Back
                </button>
                <button
                  type="button"
                  disabled={waking}
                  onClick={() => void handleWakeYuki()}
                  className="inline-flex h-[34px] cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-4 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:opacity-45"
                >
                  {waking ? "Waking Yuki…" : "Wake Yuki up"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
