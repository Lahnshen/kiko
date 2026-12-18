import {
  isTimeZone,
  relayIdOf,
  type CloudflareAccount,
  type SelfHostedPairing,
  type SelfHostedPairingRequest,
  type SelfHostedPairingStatus,
} from "@kiko/protocol"
import * as Effect from "effect/Effect"
import { ControlPlane, ControlPlaneError } from "~/backend/ControlPlane"
import { runtime } from "~/lib/runtime"
import { getAuthToken, refreshBackend, forgetBackend as forgetStoredBackend } from "~/backend/actions"
import { clearSlotBundleCache } from "../packages/runtime/slot-bundle-cache"
import { forgetRememberedScreen } from "./l0"
import { getBackendConfig } from "./backend-config"
import { isLinkedServer } from "~/backend/backend-display"
import { linkedUpdateMessage, runLinkedUpdate } from "~/backend/linked-update"
import { forgetDevice } from "~/backend/tunnel/device-keys"
import * as Schema from "effect/Schema"
import { storedJson, withStorage } from "./web-storage"

const controlPlane = <A, E>(use: (plane: ControlPlane["Service"]) => Effect.Effect<A, E>): Promise<A> => runtime.runPromise(Effect.flatMap(ControlPlane, use))

const CF_OAUTH_AUTH_URL = "https://dash.cloudflare.com/oauth2/auth"
const PKCE_VERIFIER_KEY = "kiko.cf.pkce.verifier"
const PKCE_STATE_KEY = "kiko.cf.pkce.state"
const PKCE_FALLBACK_KEY = "kiko.cf.pkce.v1"
const PKCE_TTL_MS = 10 * 60 * 1000

/** The PKCE grant kept in localStorage too, for a callback that lands in a fresh tab (sessionStorage is per tab). */
const pkceFallback = storedJson(
  PKCE_FALLBACK_KEY,
  Schema.Struct({ verifier: Schema.String, state: Schema.String, expiresAt: Schema.Number }),
  undefined,
)

function savePkceGrant(verifier: string, state: string): void {
  withStorage("session", (storage) => {
    storage.setItem(PKCE_VERIFIER_KEY, verifier)
    storage.setItem(PKCE_STATE_KEY, state)
  })
  pkceFallback.write({ verifier, state, expiresAt: Date.now() + PKCE_TTL_MS })
}

function assertOAuthState(paramsState: string | null | undefined, expectedState: string | null): void {
  // When state was stored at flow start, the callback MUST echo it exactly.
  if (expectedState && (!paramsState || expectedState !== paramsState)) {
    throw new ControlPlaneError({
      operation: "connect",
      status: 400,
      fault: "user",
      code: "oauth_state_mismatch",
      reason: "Cloudflare OAuth state mismatch — please try connecting again",
    })
  }
}

function consumePkceGrant(): { readonly verifier: string | null; readonly state: string | null } {
  const session = withStorage("session", (storage) => {
    const grant = { verifier: storage.getItem(PKCE_VERIFIER_KEY), state: storage.getItem(PKCE_STATE_KEY) }
    storage.removeItem(PKCE_VERIFIER_KEY)
    storage.removeItem(PKCE_STATE_KEY)
    return grant
  })
  const fallback = pkceFallback.read()
  pkceFallback.remove()
  if (session?.verifier) return { verifier: session.verifier, state: session.state }
  if (fallback && Date.now() <= fallback.expiresAt) {
    return { verifier: fallback.verifier, state: session?.state ?? fallback.state }
  }
  return { verifier: null, state: session?.state ?? null }
}

/** Scopes required to deploy a Kiko Worker + SQLite Durable Object + optional R2 bucket into the user's CF account. */
export const CF_OAUTH_SCOPES = [
  "workers-scripts.write",
  "account-settings.read",
  "workers-r2.write",
  "offline_access",
].join(" ")

const CF_TOKEN_TEMPLATE_KEYS = [
  { key: "workers_scripts", type: "edit" },
  { key: "account_settings", type: "read" },
  { key: "workers_r2", type: "edit" },
]

export const CF_TOKEN_TEMPLATE_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(JSON.stringify(CF_TOKEN_TEMPLATE_KEYS))}&accountId=*&zoneId=all&name=Yuki`

function base64Url(bytes: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

async function generatePkcePair(): Promise<{ readonly verifier: string; readonly challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return { verifier, challenge: base64Url(new Uint8Array(digest)) }
}

/** Launch the PKCE Cloudflare OAuth redirect flow (public client, zero secrets in browser). */
export async function startCloudflareOAuth(config?: {
  readonly clientId?: string
  readonly redirectUri?: string
}): Promise<void> {
  const health = config?.clientId ? null : await controlPlane((plane) => plane.health)
  const clientId = config?.clientId ?? health?.cfOAuthClientId ?? "0167bbe4f0276693ae891ad22026958a"
  const redirectUri =
    config?.redirectUri ??
    (typeof window !== "undefined" ? `${window.location.origin}/connect/callback` : health?.cfOAuthRedirectUri ?? "https://app.kiko.works/connect/callback")

  const { verifier, challenge } = await generatePkcePair()
  const state = base64Url(crypto.getRandomValues(new Uint8Array(16)))
  savePkceGrant(verifier, state)

  const authUrl = new URL(CF_OAUTH_AUTH_URL)
  authUrl.searchParams.set("response_type", "code")
  authUrl.searchParams.set("client_id", clientId)
  authUrl.searchParams.set("redirect_uri", redirectUri)
  authUrl.searchParams.set("scope", CF_OAUTH_SCOPES)
  authUrl.searchParams.set("state", state)
  authUrl.searchParams.set("code_challenge", challenge)
  authUrl.searchParams.set("code_challenge_method", "S256")

  window.location.assign(authUrl.toString())
}

const CONNECT_JOB_KEY = "kiko.connect.job.v1"

/** The connect job this browser started and has not finished watching: it survives a reload or a closed tab (C5). */
export function pendingConnectJob(): string | null {
  return withStorage("local", (storage) => storage.getItem(CONNECT_JOB_KEY)) ?? null
}

export function clearPendingConnectJob(): void {
  withStorage("local", (storage) => storage.removeItem(CONNECT_JOB_KEY))
}

function browserTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return zone && isTimeZone(zone) ? zone : "UTC"
}

// StrictMode double effects and remounts must never spend the single-use authorization code twice.
const IN_FLIGHT_CONNECT_TTL_MS = 60_000
const MAX_IN_FLIGHT_CONNECTS = 16
const inFlightConnects = new Map<string, { readonly promise: Promise<string>; expiresAt: number }>()

function pruneInFlightConnects(now: number): void {
  for (const [code, entry] of inFlightConnects) {
    if (entry.expiresAt <= now) inFlightConnects.delete(code)
  }
}

function getInFlightConnect(code: string): Promise<string> | undefined {
  pruneInFlightConnects(Date.now())
  return inFlightConnects.get(code)?.promise
}

function rememberInFlightConnect(code: string, promise: Promise<string>): void {
  const now = Date.now()
  pruneInFlightConnects(now)
  if (!inFlightConnects.has(code) && inFlightConnects.size >= MAX_IN_FLIGHT_CONNECTS) {
    const oldest = inFlightConnects.keys().next().value
    if (oldest !== undefined) inFlightConnects.delete(oldest)
  }
  inFlightConnects.delete(code)
  inFlightConnects.set(code, { promise, expiresAt: now + IN_FLIGHT_CONNECT_TTL_MS })
}

function settleInFlightConnect(code: string, promise: Promise<string>, failed: boolean): void {
  const now = Date.now()
  pruneInFlightConnects(now)
  const entry = inFlightConnects.get(code)
  if (entry?.promise !== promise) return
  if (failed) {
    inFlightConnects.delete(code)
    return
  }
  inFlightConnects.set(code, { promise, expiresAt: now + IN_FLIGHT_CONNECT_TTL_MS })
}

/**
 * Hands the `/connect/callback` code to the control plane, which exchanges it server-side exactly once and runs the
 * deploy as a job (C5). Resolves with the job id.
 */
export function startConnectJob(clerkToken: string, params: { readonly code: string; readonly state?: string | null }): Promise<string> {
  const existing = getInFlightConnect(params.code)
  if (existing) return existing

  const promise = (async () => {
    const { verifier: codeVerifier, state: expectedState } = consumePkceGrant()
    assertOAuthState(params.state, expectedState)
    if (!codeVerifier) throw new Error("Missing PKCE verifier. Start Cloudflare sign-in again.")
    const jobId = await controlPlane((plane) =>
      plane.connect(clerkToken, {
        code: params.code,
        codeVerifier,
        redirectUri: `${window.location.origin}/connect/callback`,
        timezone: browserTimeZone(),
      }),
    )
    withStorage("local", (storage) => storage.setItem(CONNECT_JOB_KEY, jobId))
    return jobId
  })()

  rememberInFlightConnect(params.code, promise)
  void promise.then(
    () => settleInFlightConnect(params.code, promise, false),
    () => settleInFlightConnect(params.code, promise, true),
  )
  return promise
}

/** Probe a user-pasted Cloudflare API token and return its accessible accounts. */
export async function probeCloudflareApiToken(
  clerkToken: string,
  cfApiToken: string,
): Promise<readonly CloudflareAccount[]> {
  return controlPlane((plane) => plane.probeToken(clerkToken, cfApiToken))
}

/** Deploy (or 1-click upgrade) the headless Kiko Worker into the user's own Cloudflare account. */
export async function deployCloudflareBackend(
  clerkToken: string,
  input: {
    /** Optional for upgrades against an already-connected account; omitted (never "") when absent. */
    readonly cfAccessToken?: string | null
    readonly cfRefreshToken?: string | null
    readonly accountId: string
    readonly workerName?: string
    readonly subdomain?: string
    readonly preferR2?: boolean
  },
): Promise<void> {
  const { cfAccessToken, ...rest } = input
  await controlPlane((plane) =>
    plane.deploy(clerkToken, { ...rest, ...(cfAccessToken?.trim() ? { cfAccessToken } : {}), timezone: browserTimeZone() }),
  )
  await refreshBackend()
}

/**
 * Connects a Kiko server the user runs themselves (a VPS, or a computer behind a tunnel). The control plane reaches it
 * from the cloud and checks the key before storing it, so a refusal names what to fix.
 */
export async function connectSelfHostedBackend(clerkToken: string, origin: string, accessKey: string): Promise<void> {
  await controlPlane((plane) => plane.connectSelfHosted(clerkToken, { origin: origin.trim(), accessKey: accessKey.trim() }))
  await refreshBackend()
}

/** Starts a setup command for this account, registering the browser's code hash and tagged device key. */
export async function createSelfHostedPairing(clerkToken: string, request: SelfHostedPairingRequest): Promise<SelfHostedPairing> {
  return controlPlane((plane) => plane.createPairing(clerkToken, request))
}

/** How far the setup command got: not run yet, linked and starting, connected, or expired. */
export async function selfHostedPairingStatus(clerkToken: string, pairingId: string): Promise<SelfHostedPairingStatus> {
  return controlPlane((plane) =>
    plane.pairingStatus(clerkToken, pairingId).pipe(
      // A command the account no longer has was replaced by a newer one (another tab, say): its code is dead.
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.succeed<SelfHostedPairingStatus>({ state: "expired" }),
      ),
    ),
  )
}

/** Forgets the backend and drops client caches keyed by package/assets from the previous backend. */
export async function forgetBackend(): Promise<void> {
  forgetRememberedScreen()
  await forgetStoredBackend()
  clearSlotBundleCache()
  if (typeof navigator !== "undefined") {
    navigator.serviceWorker?.controller?.postMessage({ type: "clear-package-cache" })
  }
}

export async function disconnectBackend(clerkToken: string): Promise<void> {
  await controlPlane((plane) => plane.disconnect(clerkToken))
  const stored = getBackendConfig()
  // A linked server's id is part of its relay address; any other backend has no device key to forget.
  const relayId = stored === null ? null : relayIdOf(stored.backendOrigin)
  if (relayId !== null) {
    try {
      await forgetDevice(relayId)
    } catch {
      // The server already forgot this browser; a local key that cannot be removed must not block unlinking.
    }
  }
  await forgetBackend()
}

/** One-click update of the connected backend to the release the control plane serves (C1's unsupported_version). */
export async function updateBackend(): Promise<void> {
  const backend = getBackendConfig()
  if (backend !== null && isLinkedServer(backend)) {
    const result = await runLinkedUpdate({ latestVersion: backend.latestVersion })
    if (result.kind !== "updated") throw new Error(linkedUpdateMessage(result))
    return
  }
  if (backend?.kind === "self_hosted") throw new Error(linkedUpdateMessage({ kind: "manual" }))
  const token = await getAuthToken()
  if (!token || !backend?.cfAccountId) throw new Error("Sign in to update your backend.")
  await deployCloudflareBackend(token, { accountId: backend.cfAccountId, ...(backend.workerName ? { workerName: backend.workerName } : {}) })
}
