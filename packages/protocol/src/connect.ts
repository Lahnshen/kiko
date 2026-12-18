import * as Schema from "effect/Schema"
import { RELAY_PATH } from "./relay"

/** Where a Cloudflare connect job stands (contract C5). */
export const ConnectJobState = Schema.Literals([
  "exchanging",
  "choose_account",
  "uploading",
  "enabling_route",
  "verifying_reachability",
  "done",
  "failed",
])
export type ConnectJobState = typeof ConnectJobState.Type

/** Who can fix a failed step: the user (account, permissions, a name clash), the platform, or nobody (retry later). */
export const DeployFault = Schema.Literals(["user", "platform", "transient"])
export type DeployFault = typeof DeployFault.Type

/** True when the runtime's Intl knows `zone` as an IANA time zone. */
export const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export const CloudflareAccount = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  subdomain: Schema.NullOr(Schema.String),
  r2Enabled: Schema.Boolean,
  existingWorker: Schema.Boolean,
})
export type CloudflareAccount = typeof CloudflareAccount.Type

/** `GET /api/control/health`: the deployed web build and backend release. */
export const ControlPlaneHealth = Schema.Struct({
  webBuildId: Schema.NullOr(Schema.String),
  latestServerVersion: Schema.String,
  cfOAuthClientId: Schema.String,
  cfOAuthRedirectUri: Schema.String,
})
export type ControlPlaneHealth = typeof ControlPlaneHealth.Type

/** Where a user's backend runs: a Worker deployed into their Cloudflare account, or a server they run themselves. */
export const BackendKind = Schema.Literals(["cloudflare", "self_hosted"])
export type BackendKind = typeof BackendKind.Type

/** A user's deployed backend, as the control plane hands it to the web app. */
export const ConnectedBackend = Schema.Struct({
  /** The user's own backend. The browser reaches it only through app.kiko.works' `/api` gateway, which holds its key. */
  backendOrigin: Schema.String,
  /** Absent from control planes older than self-hosting, which only knew Cloudflare backends. */
  kind: Schema.optionalKey(BackendKind),
  /** A self-hosted server linked by the setup command: the name of the computer it runs on. */
  serverName: Schema.optionalKey(Schema.String),
  cfAccountId: Schema.NullOr(Schema.String),
  cfSubdomain: Schema.NullOr(Schema.String),
  workerName: Schema.NullOr(Schema.String),
  r2Enabled: Schema.Boolean,
  maxFileBytes: Schema.Number,
  deployedVersion: Schema.String,
  latestVersion: Schema.String,
  updateAvailable: Schema.Boolean,
  updatedAt: Schema.Number,
})
export type ConnectedBackend = typeof ConnectedBackend.Type

/** `GET /api/control/jobs/:id` (contract C5). `step` refines `state`, e.g. `dns_pending` while DNS propagates. */
export const ConnectJob = Schema.Struct({
  id: Schema.String,
  state: ConnectJobState,
  step: Schema.String,
  startedAt: Schema.Number,
  updatedAt: Schema.Number,
  accounts: Schema.optionalKey(Schema.Array(CloudflareAccount)),
  backend: Schema.optionalKey(ConnectedBackend),
  error: Schema.optionalKey(Schema.Struct({ fault: DeployFault, message: Schema.String })),
})
export type ConnectJob = typeof ConnectJob.Type

/** Control-plane paths for the connect job. */
export const CONTROL_API = {
  connect: () => "/api/control/cloudflare/connect",
  job: (jobId: string) => `/api/control/jobs/${encodeURIComponent(jobId)}`,
  jobAccount: (jobId: string) => `/api/control/jobs/${encodeURIComponent(jobId)}/account`,
  jobRetry: (jobId: string) => `/api/control/jobs/${encodeURIComponent(jobId)}/retry`,
  rum: () => "/api/control/rum",
  selfHosted: () => "/api/control/backend/self-hosted",
  /** `POST` starts a setup command for this account; `GET ?id=` says how far it got. */
  selfHostedPairing: () => "/api/control/backend/self-hosted/pairing",
  /** `POST` from the setup command on the user's machine, authenticated by the one-time code alone. */
  selfHostedPair: () => "/api/control/backend/self-hosted/pair",
  /** The WebSocket a linked server keeps open to app.kiko.works, carrying its traffic (no inbound port needed). */
  relay: () => RELAY_PATH,
  signout: () => "/api/control/signout",
} as const

/** `GET /install.sh` on app.kiko.works: the setup script the pairing command pipes into `sh`. */
export const INSTALL_SCRIPT_PATH = "/install.sh"

/** The command a user pastes on the machine that should run Kiko. The code is single-use and expires. */
export const selfHostedInstallCommand = (appOrigin: string, code: string): string =>
  `curl -fsSL ${appOrigin}${INSTALL_SCRIPT_PATH} | sh -s -- --pair ${code}`

/** Updates Kiko on a computer the setup command installed, keeping its data and its link. */
export const selfHostedUpdateCommand = (appOrigin: string): string => `curl -fsSL ${appOrigin}${INSTALL_SCRIPT_PATH} | sh`

/** `POST CONTROL_API.selfHostedPairing()`: a fresh one-time code for the setup command. */
export const SelfHostedPairing = Schema.Struct({
  pairingId: Schema.String,
  code: Schema.String,
  expiresAt: Schema.Number,
})
export type SelfHostedPairing = typeof SelfHostedPairing.Type

/**
 * How far a setup command got: not run yet, run and linked but the server not connected yet, connected, or expired
 * unused.
 */
export const SelfHostedPairingState = Schema.Literals(["waiting", "linked", "online", "expired"])
export type SelfHostedPairingState = typeof SelfHostedPairingState.Type

export const SelfHostedPairingStatus = Schema.Struct({
  state: SelfHostedPairingState,
  serverName: Schema.optionalKey(Schema.String),
})
export type SelfHostedPairingStatus = typeof SelfHostedPairingStatus.Type

/** `POST CONTROL_API.selfHostedPair()`: what the setup command reports about the server it installed. */
export const SelfHostedPairBody = Schema.Struct({
  code: Schema.String.check(Schema.isMinLength(16), Schema.isMaxLength(128)),
  accessKey: Schema.String.check(Schema.isMinLength(16), Schema.isMaxLength(512)),
  serverName: Schema.String.check(Schema.isMaxLength(256)),
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  protocol: Schema.Number,
  r2: Schema.Boolean,
  maxFileBytes: Schema.Number,
})
export type SelfHostedPairBody = typeof SelfHostedPairBody.Type

/**
 * The backend origin stored for a server linked through the relay. It is no network address: app.kiko.works reaches
 * such a server only over the WebSocket the server itself keeps open.
 */
const RELAY_ORIGIN_PREFIX = "relay://"
export const relayOrigin = (relayId: string): string => `${RELAY_ORIGIN_PREFIX}${relayId}`
export const isRelayOrigin = (origin: string): boolean => /^relay:\/\/[0-9a-f]{32}$/.test(origin)
/** The relay id an origin names, or null. */
export const relayIdOf = (origin: string): string | null => (isRelayOrigin(origin) ? origin.slice(RELAY_ORIGIN_PREFIX.length) : null)

/** `POST /api/control/backend/self-hosted`: the server's public address and the access key it printed on first start. */
export const SelfHostedConnectBody = Schema.Struct({
  origin: Schema.String.check(Schema.isMaxLength(2048)),
  accessKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
})
export type SelfHostedConnectBody = typeof SelfHostedConnectBody.Type

/** Host names that never reach a server from the public internet, or that are Kiko's own. */
const UNREACHABLE_HOST = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|private|home\.arpa|kiko\.works)$/
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/** Loopback, private, link-local, carrier-grade NAT (Tailscale) and other non-public IPv4 ranges. */
const isNonPublicIpv4 = (host: string): boolean => {
  const octets = IPV4.exec(host)?.slice(1).map(Number)
  if (!octets) return false
  const [a = 0, b = 0] = octets
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  )
}

/**
 * The origin app.kiko.works may reach a self-hosted backend at, or null. Only public HTTPS: app.kiko.works runs in the
 * cloud, so a server on `localhost` or a home network needs a public address first (a tunnel or a reverse proxy).
 * Anything after the origin (a path, the `#kiko-key=` of a sign-in link) is dropped.
 */
export const selfHostedOrigin = (raw: string): string | null => {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null
  const host = url.hostname.toLowerCase().replace(/\.$/, "")
  if (!host.includes(".") || host.startsWith("[") || UNREACHABLE_HOST.test(host) || isNonPublicIpv4(host)) return null
  return url.origin
}
