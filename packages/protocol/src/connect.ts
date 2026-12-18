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
  /** A self-hosted server linked by the setup command: its operating system, for the commands the app shows. */
  serverPlatform: Schema.optionalKey(Schema.Literals(["darwin", "linux", "win32"])),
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

/** `GET /install.sh` on app.kiko.works: the setup script for macOS and Linux, piped into `sh`. */
export const INSTALL_SCRIPT_PATH = "/install.sh"
/** `GET /install.ps1` on app.kiko.works: the setup script for Windows, piped into PowerShell's `iex`. */
export const INSTALL_PS1_PATH = "/install.ps1"

/** Which terminal a command is for: `sh` on macOS and Linux, PowerShell on Windows. */
export type CommandShell = "unix" | "windows"

/**
 * The command a user pastes on the machine that should run Kiko. The code is single-use and expires. It travels in the
 * environment, not as an argument: other accounts on the same machine can read a process's arguments, and whoever
 * holds a `link` code first can link a server of their own to the account.
 */
export const selfHostedInstallCommand = (appOrigin: string, code: string, shell: CommandShell = "unix"): string =>
  shell === "windows"
    ? `$env:KIKO_PAIR="${code}"; irm ${appOrigin}${INSTALL_PS1_PATH} | iex`
    : `curl -fsSL ${appOrigin}${INSTALL_SCRIPT_PATH} | KIKO_PAIR=${code} sh`

/** Lets one more browser open the encrypted tunnel to an already linked server: run on that server. */
export const selfHostedAddDeviceCommand = (code: string, shell: CommandShell = "unix"): string =>
  shell === "windows" ? `& "$env:USERPROFILE\\.kiko\\bin\\kiko.cmd" add-device ${code}` : `~/.kiko/bin/kiko add-device ${code}`

const HEX_64 = /^[0-9a-f]{64}$/
/** A Kiko release as a server reports it, such as `0.3.25` or `0.4.0-beta.1`. */
const RELEASE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/
const HEX_32 = /^[0-9a-f]{32}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/
/** A raw P-256 public key (65 bytes) as unpadded base64url. */
const PublicKeyText = Schema.String.check(Schema.isPattern(BASE64URL), Schema.isMinLength(87), Schema.isMaxLength(87))
/** An HMAC-SHA256 tag (32 bytes) as unpadded base64url. */
const TagText = Schema.String.check(Schema.isPattern(BASE64URL), Schema.isMinLength(43), Schema.isMaxLength(43))

/**
 * What a setup command is for: `link` installs and links a server to the account (replacing any backend it had);
 * `device` lets this browser open the encrypted tunnel to the server the account already has.
 */
const SelfHostedPairingPurpose = Schema.Literals(["link", "device"])
type SelfHostedPairingPurpose = typeof SelfHostedPairingPurpose.Type

/**
 * `POST CONTROL_API.selfHostedPairing()`. The browser makes the one-time code itself (`newPairingCode` in
 * `./tunnel.ts`) and sends only its hash, with its device key tagged by the code: app.kiko.works never learns the code,
 * so it can neither claim it nor swap the keys it carries.
 */
export const SelfHostedPairingRequest = Schema.Struct({
  purpose: SelfHostedPairingPurpose,
  /** `pairingCodeHash(code)`. */
  codeHash: Schema.String.check(Schema.isPattern(HEX_64)),
  devicePublicKey: PublicKeyText,
  /** `pairingTag(code, "device", devicePublicKey)`. */
  deviceTag: TagText,
  /** How the browser describes itself in the server's device list, e.g. "Chrome on macOS". */
  deviceName: Schema.String.check(Schema.isMaxLength(120)),
})
export type SelfHostedPairingRequest = typeof SelfHostedPairingRequest.Type

/** The answer to `SelfHostedPairingRequest`: the handle the web app polls with. */
export const SelfHostedPairing = Schema.Struct({
  pairingId: Schema.String,
  expiresAt: Schema.Number,
})
export type SelfHostedPairing = typeof SelfHostedPairing.Type

/**
 * How far a setup command got: not run yet, run and linked but the server not connected yet, connected, or expired
 * unused.
 */
export const SelfHostedPairingState = Schema.Literals(["waiting", "linked", "online", "expired"])
export type SelfHostedPairingState = typeof SelfHostedPairingState.Type

/** `GET CONTROL_API.selfHostedPairing()?id=`. Once linked it carries the server's tagged identity key to pin. */
export const SelfHostedPairingStatus = Schema.Struct({
  state: SelfHostedPairingState,
  serverName: Schema.optionalKey(Schema.String),
  relayId: Schema.optionalKey(Schema.String),
  serverPublicKey: Schema.optionalKey(Schema.String),
  /** `pairingTag(code, "server", serverPublicKey)`: the browser pins the key only when this verifies. */
  serverTag: Schema.optionalKey(Schema.String),
  serverPlatform: Schema.optionalKey(Schema.Literals(["darwin", "linux", "win32"])),
})
export type SelfHostedPairingStatus = typeof SelfHostedPairingStatus.Type

/** `POST CONTROL_API.selfHostedPair()`: what the setup command reports about the server it installed. */
export const SelfHostedPairBody = Schema.Struct({
  /** `pairingCodeHash(code)`: the code itself never leaves the server either. */
  codeHash: Schema.String.check(Schema.isPattern(HEX_64)),
  /**
   * The key the server's agent connects to the relay with. It opens nothing else: the server accepts the owner's
   * requests only through the encrypted tunnel, never on this key.
   */
  relayKey: Schema.String.check(Schema.isMinLength(32), Schema.isMaxLength(512)),
  serverPublicKey: PublicKeyText,
  /** `pairingTag(code, "server", serverPublicKey)`. */
  serverTag: TagText,
  serverName: Schema.String.check(Schema.isMaxLength(256)),
  version: Schema.String.check(Schema.isPattern(RELEASE_VERSION)),
  /**
   * What the command on the server was: the setup command (`link`) or `kiko add-device` (`device`). A code made for
   * the other purpose is refused before anything changes, so a mixed-up code cannot replace the account's server.
   */
  purpose: SelfHostedPairingPurpose,
  protocol: Schema.Number,
  r2: Schema.Boolean,
  maxFileBytes: Schema.Number,
  platform: Schema.Literals(["darwin", "linux", "win32"]),
  /** The relay this server is already linked as, if any: required for a `device` code. */
  relayId: Schema.optionalKey(Schema.String.check(Schema.isPattern(HEX_32))),
})
export type SelfHostedPairBody = typeof SelfHostedPairBody.Type

/** The answer to `SelfHostedPairBody`: the browser's tagged device key, for the server to verify and accept. */
export const SelfHostedPairAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  purpose: SelfHostedPairingPurpose,
  relayId: Schema.String,
  serverName: Schema.String,
  devicePublicKey: Schema.String,
  deviceTag: Schema.String,
  deviceName: Schema.String,
})
export type SelfHostedPairAnswer = typeof SelfHostedPairAnswer.Type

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
